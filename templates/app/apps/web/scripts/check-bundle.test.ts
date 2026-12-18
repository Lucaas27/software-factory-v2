import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "vite";
import { expect, test } from "vitest";

// Strings only the dev page and its fake data contain.
const DEV_MARKERS = ["developer-page", "Fake item"];

async function bundleText(mode: string): Promise<string> {
  const outDir = mkdtempSync(join(tmpdir(), `web-${mode}-`));
  try {
    await build({ mode, logLevel: "silent", build: { outDir, emptyOutDir: true } });
    const assets = join(outDir, "assets");
    return readdirSync(assets)
      .filter((file) => file.endsWith(".js"))
      .map((file) => readFileSync(join(assets, file), "utf8"))
      .join("\n");
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
}

test("the staging build contains the dev page (so the search below can find it)", async () => {
  const text = await bundleText("staging");
  for (const marker of DEV_MARKERS) expect(text).toContain(marker);
});

test("the production build does not contain the dev page", async () => {
  const text = await bundleText("production");
  for (const marker of DEV_MARKERS) expect(text).not.toContain(marker);
  expect(text).toContain("First sample item");
});
