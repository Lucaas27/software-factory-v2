import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, test } from "vitest";
import { projectRepository } from "../src/goals/new-project.ts";
import { bundleId, renderTemplate, slugOf } from "../src/server/app-template.ts";

const directory = join(import.meta.dirname, "..", "templates", "app");
const input = { directory, owner: "Lucas", name: "My_App.v2", displayName: "My App", web: false };

const text = (files: { path: string; bytes: Buffer }[], path: string) => {
  const file = files.find((entry) => entry.path === path);
  if (!file) throw new Error(`${path} was not rendered`);
  return file.bytes.toString("utf8");
};

test("bundle ids are letters and digits only, valid on iOS and Android", () => {
  const shape = /^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)+$/;
  const cases: [string, string, string][] = [
    ["Lucas", "My_App.v2", "app.lucas.myappv2"],
    ["acme", "my-app-v2", "app.acme.myappv2"],
    ["acme", "_", "app.acme.app"],
    ["acme", "_foo", "app.acme.foo"],
    ["9lives", "2048", "app.x9lives.x2048"],
    ["ACME", "APP", "app.acme.app"],
    ["my.org", "x", "app.myorg.x"],
    ["", "!", "app.app.app"],
  ];
  for (const [owner, name, expected] of cases) {
    expect(bundleId(owner, name)).toBe(expected);
    expect(bundleId(owner, name)).toMatch(shape);
  }
});

test("a slug is lowercase letters, digits and dashes, at most 40 characters", () => {
  expect(slugOf("My_App.v2")).toBe("my-app-v2");
  expect(slugOf("a".repeat(60))).toHaveLength(40);
  expect(slugOf("___")).toBe("app");
});

test("placeholders are filled and none are left behind", async () => {
  const files = await renderTemplate(input);
  const config = text(files, "apps/mobile/app.config.ts");
  expect(config).toContain("app.lucas.myappv2");
  expect(config).toContain('const displayName = "My App";');
  expect(config).toContain('const bundleId = "app.lucas.myappv2";');
  expect(config).not.toContain("{{");
  expect(text(files, "apps/mobile/maestro/smoke.yaml")).toContain('appId: "app.lucas.myappv2.staging"');
  for (const file of files) {
    // JSX style objects and workflow expressions use double braces too; only ours are named.
    expect(file.bytes.toString("utf8")).not.toMatch(
      /\{\{(name|slug|displayName|bundleId|owner|expoProjectId|expoOwner)\}\}/,
    );
  }
});

/** The rendered phone config, loaded as the build would load it for one variant. */
async function loadConfig(files: { path: string; bytes: Buffer }[], variant: string) {
  const scratch = mkdtempSync(join(tmpdir(), "config-"));
  const previous = process.env.APP_VARIANT;
  try {
    const path = join(scratch, `app.config.${variant}.ts`);
    writeFileSync(path, text(files, "apps/mobile/app.config.ts"));
    process.env.APP_VARIANT = variant;
    return (await import(path)).default as Record<string, unknown> & { extra: Record<string, unknown> };
  } finally {
    if (previous === undefined) delete process.env.APP_VARIANT;
    else process.env.APP_VARIANT = previous;
    rmSync(scratch, { recursive: true, force: true });
  }
}

test("the Expo project the factory made is the config's owner, update URL and EAS project ID", async () => {
  const projectId = "1234abcd-0000-4000-8000-000000000000";
  const files = await renderTemplate({ ...input, expo: { owner: "acme-team", projectId } });
  // The staging workflow waits for the phone while this text is in the file.
  expect(text(files, "apps/mobile/app.config.ts")).not.toContain("EAS_PROJECT_ID_PLACEHOLDER");
  const config = await loadConfig(files, "staging");
  expect(config.owner).toBe("acme-team");
  expect(config.updates).toMatchObject({ url: `https://u.expo.dev/${projectId}` });
  expect(config.extra.eas).toEqual({ projectId });
});

test("without an Expo project the placeholder stays for the workflow, and EAS is given no owner or ID", async () => {
  const files = await renderTemplate(input);
  expect(text(files, "apps/mobile/app.config.ts")).toContain("EAS_PROJECT_ID_PLACEHOLDER");
  const config = await loadConfig(files, "production");
  expect(config.owner).toBeUndefined();
  expect(config.updates).toMatchObject({ url: "https://u.expo.dev/EAS_PROJECT_ID_PLACEHOLDER" });
  expect(config.extra.eas).toBeUndefined();
});

test("an Expo owner or ID that could break the config's strings is refused", async () => {
  const projectId = "1234abcd-0000-4000-8000-000000000000";
  await expect(renderTemplate({ ...input, expo: { owner: 'a"b', projectId } })).rejects.toThrow();
  await expect(renderTemplate({ ...input, expo: { owner: "acme", projectId: 'x"' } })).rejects.toThrow();
});

test("the slug is filled in the Worker name, the database, the bucket and workflow scripts", async () => {
  const files = await renderTemplate({ ...input, web: true });
  const api = text(files, "apps/api/wrangler.jsonc");
  expect(api).toContain('"name": "my-app-v2-api-staging"');
  expect(api).toContain('"database_name": "my-app-v2-staging"');
  expect(api).toContain('"bucket_name": "my-app-v2-staging-files"');
  expect(text(files, "apps/web/wrangler.jsonc")).toContain('"name": "my-app-v2-web-staging"');
  expect(text(files, ".github/workflows/staging.yml")).toContain('names.mjs worker "my-app-v2" staging');
  expect(text(files, ".github/workflows/setup-staging.yml")).toContain('names.mjs worker "my-app-v2" api-staging');
  expect(text(files, ".github/workflows/ci.yml")).not.toContain("secrets.");
});

test("a display name with quotes cannot break a string in the config", async () => {
  const files = await renderTemplate({ ...input, displayName: 'Say "hi" \\ now' });
  expect(text(files, "apps/mobile/app.config.ts")).toContain('"Say \\"hi\\" \\\\ now"');
});

test("without a web app, apps/web and every marked line are gone", async () => {
  const files = await renderTemplate(input);
  expect(files.some((file) => file.path.startsWith("apps/web/"))).toBe(false);
  expect(files.some((file) => file.path.startsWith("apps/web"))).toBe(false);
  for (const path of [
    ".github/workflows/staging.yml",
    ".github/workflows/ci.yml",
    ".github/workflows/e2e.yml",
    "README.md",
  ]) {
    const body = text(files, path);
    expect(body).not.toMatch(/(# web|\/\/ web|<!-- web -->)\s*$/m);
    if (path !== "README.md") expect(body).not.toContain("apps/web");
  }
  expect(text(files, "README.md")).not.toContain("the web app (Vite");
  expect(JSON.parse(text(files, "package.json")).workspaces).toBeDefined();
  expect(text(files, ".github/workflows/ci.yml")).not.toContain("preview:");
});

test("with a web app, apps/web stays and the markers are removed cleanly", async () => {
  const files = await renderTemplate({ ...input, web: true });
  expect(files.some((file) => file.path === "apps/web/wrangler.jsonc")).toBe(true);
  const staging = text(files, ".github/workflows/staging.yml");
  expect(staging).toContain("npm run build:staging -w @app/web");
  expect(staging).not.toMatch(/(# web|\/\/ web|<!-- web -->)\s*$/m);
  expect(staging).not.toMatch(/[ \t]+$/m);
  expect(text(files, "README.md")).toContain("- `apps/web`: the web app");
  expect(text(files, "README.md")).not.toMatch(/<!-- web -->\s*$/m);
});

test("without a phone app, nothing of it is left: no folder, scripts, workflows or store text", async () => {
  const files = await renderTemplate({ ...input, web: true, mobile: false });
  const paths = files.map((file) => file.path);
  expect(paths.some((path) => path.startsWith("apps/mobile"))).toBe(false);
  for (const path of [
    ".github/workflows/store-review.yml",
    ".github/workflows/setup-signing.yml",
    "scripts/ios-signing.mjs",
    "scripts/ios-signing.test.mjs",
    "scripts/store-submit.mjs",
    "scripts/store-check.mjs",
    "scripts/fingerprint.mjs",
    "scripts/native-changed.mjs",
    "apps/web/src/features/landing/landing.screen.tsx",
    "README.web-only.md",
  ]) {
    expect(paths).not.toContain(path);
  }
  // The short README stands in for the long one.
  expect(text(files, "README.md")).toContain("a web product");
  expect(text(files, "README.md")).not.toMatch(/Expo|App Store|TestFlight/);

  const root = JSON.parse(text(files, "package.json"));
  expect(root.devDependencies).not.toHaveProperty("eas-cli");
  expect(root.devDependencies).not.toHaveProperty("@expo/fingerprint");
  expect(root.overrides).not.toHaveProperty("react-native");
  expect(root.scripts.check).not.toContain("store-check");
  expect(root.scripts.check).toContain("check-migrations");

  for (const path of paths.filter((one) => one.startsWith(".github/workflows/"))) {
    const body = text(files, path);
    expect(body, path).not.toMatch(/eas-cli|EXPO_TOKEN|APP_STORE_CONNECT|apps\/mobile|native-changed|maestro/i);
    expect(body, path).not.toMatch(/^\s*#\s*phone-(start|end)\s*$|#\s*phone\s*$/m);
  }
  expect(text(files, "apps/web/src/App.tsx")).not.toContain("Landing");
  expect(text(files, "apps/web/src/App.tsx")).toContain("<HomeScreen />");
  expect(text(files, "apps/web/src/store-links.ts")).not.toContain("bundleId");
  expect(text(files, "AGENTS.md")).not.toContain("on the phone first");
});

test("with a phone app (the default) every phone file stays and no marker is left", async () => {
  for (const mobile of [undefined, true]) {
    const files = await renderTemplate({ ...input, web: true, mobile });
    const paths = files.map((file) => file.path);
    expect(paths).toContain("apps/mobile/app.config.ts");
    expect(paths).toContain(".github/workflows/store-review.yml");
    expect(paths).toContain("apps/web/src/features/landing/landing.screen.tsx");
    expect(paths).not.toContain("README.web-only.md");
    expect(JSON.parse(text(files, "package.json")).devDependencies).toHaveProperty("eas-cli");
    for (const file of files) {
      const body = file.bytes.toString("utf8");
      if (file.path === "src/server/app-template.ts") continue;
      expect(body, file.path).not.toMatch(/^\s*(#|\/\/|<!--) phone-(start|end)( -->)?\s*$/m);
      expect(body, file.path).not.toMatch(/(# |\/\/ |<!-- )phone( -->)?\s*$/m);
    }
    // No dropped block leaves two blank lines side by side.
    expect(text(files, "apps/web/src/App.tsx")).not.toMatch(/\n\n\n/);
  }
});

test("never renders dependencies, build output or ignored files", async () => {
  const files = await renderTemplate({ ...input, web: true });
  expect(files.some((file) => /(^|\/)(node_modules|dist|\.expo|\.wrangler|coverage)\//.test(file.path))).toBe(false);
  expect(files.some((file) => file.path.startsWith(".git/"))).toBe(false);
  expect(files.map((file) => file.path)).toContain(".gitignore");
});

test("binary files and ignored folders in a scratch template behave", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tpl-"));
  try {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0xff, 0xfe, 0x7b, 0x7b, 0x6e, 0x61, 0x6d, 0x65, 0x7d, 0x7d]);
    mkdirSync(join(dir, "assets"));
    writeFileSync(join(dir, "assets", "icon.png"), png);
    writeFileSync(
      join(dir, "assets", "latin.bin"),
      Buffer.from([0xff, 0xfe, 0x7b, 0x7b, 0x6e, 0x61, 0x6d, 0x65, 0x7d, 0x7d]),
    );
    writeFileSync(join(dir, "a.txt"), "{{name}} $& {{owner}}");
    writeFileSync(join(dir, ".gitignore"), "build-output\n*.log\n");
    mkdirSync(join(dir, "build-output"));
    writeFileSync(join(dir, "build-output", "x.txt"), "x");
    writeFileSync(join(dir, "debug.log"), "x");
    mkdirSync(join(dir, "node_modules"));
    writeFileSync(join(dir, "node_modules", "y.txt"), "y");
    symlinkSync("/etc/hostname", join(dir, "link"));
    const files = await renderTemplate({ ...input, directory: dir });
    expect(files.find((file) => file.path === "assets/icon.png")?.bytes.equals(png)).toBe(true);
    expect(files.find((file) => file.path === "assets/latin.bin")?.bytes.toString("latin1")).toContain("{{name}}");
    expect(text(files, "a.txt")).toBe("My_App.v2 $& Lucas");
    expect(files.map((file) => file.path).sort()).toEqual([
      ".gitignore",
      "a.txt",
      "assets/icon.png",
      "assets/latin.bin",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rejects names that could escape or break a file", async () => {
  await expect(renderTemplate({ ...input, name: "../x" })).rejects.toThrow();
  await expect(renderTemplate({ ...input, owner: "a b" })).rejects.toThrow();
  await expect(renderTemplate({ ...input, displayName: " " })).rejects.toThrow();
});

test("the rendered template stays small enough to commit in one go", async () => {
  const files = await renderTemplate({ ...input, web: true });
  expect(files.length).toBeLessThan(400);
  expect(files.reduce((sum, file) => sum + file.bytes.length, 0)).toBeLessThan(2_000_000);
  expect(new Set(files.map((file) => file.path)).size).toBe(files.length);
});

test("a repository has a web app unless it says it does not want one", () => {
  const base = { name: "side-quest" };
  expect(projectRepository.parse(base).web).toBe(true);
  expect(projectRepository.parse({ ...base, web: false }).web).toBe(false);
  expect(projectRepository.safeParse({ ...base, web: "yes" }).success).toBe(false);
});

test("the whole real template renders without a leftover placeholder", async () => {
  for (const web of [true, false]) {
    const files = await renderTemplate({ ...input, web });
    for (const file of files) {
      expect(file.bytes.toString("utf8")).not.toMatch(/(?<!\$)\{\{\s*[A-Za-z_]\w*\s*\}\}/);
    }
    // The API test config still has to find the slug placeholder in the rendered wrangler file.
    expect(text(files, "apps/api/vitest.config.ts")).toContain('"{{" + "slug}}"');
  }
});

test("an unknown placeholder stops the render and names the file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tpl-"));
  try {
    writeFileSync(join(dir, "a.txt"), "ok {{name}} but {{nmae}}");
    await expect(renderTemplate({ ...input, directory: dir })).rejects.toThrow(/a\.txt.*\{\{nmae\}\}/);
    writeFileSync(join(dir, "a.txt"), ["$", "{{ secrets.X }} and style={{ a: 1 }} and $", "{{ env }}"].join(""));
    expect((await renderTemplate({ ...input, directory: dir }))[0]?.path).toBe("a.txt");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the design pack and the factory's notes do not fail the rendered repository's checks", async () => {
  // Approval commits the planner's mockups to design/ and jobs write notes to .factory/; neither is the app's code,
  // and Biome failing on them turned a new product's first CI run red before any job ran.
  const files = await renderTemplate(input);
  const scratch = mkdtempSync(join(tmpdir(), "rendered-"));
  try {
    for (const file of files) {
      mkdirSync(dirname(join(scratch, file.path)), { recursive: true });
      writeFileSync(join(scratch, file.path), file.bytes);
    }
    mkdirSync(join(scratch, "design"));
    writeFileSync(
      join(scratch, "design", "home.html"),
      '<html><head><style>a b { color: red; } b { color: blue; }</style></head><body><a href="x.html"></a></body></html>',
    );
    writeFileSync(join(scratch, "design", "style.md"), "# Style\n## Colours\n- primary\n");
    mkdirSync(join(scratch, ".factory", "decisions"), { recursive: true });
    writeFileSync(join(scratch, ".factory", "decisions", "2026-12-20-tests.md"), "Tests: scripts/*.test.mjs\n");
    const result = spawnSync("npx", ["biome", "check", `--config-path=${scratch}`, scratch], {
      cwd: join(import.meta.dirname, ".."),
      encoding: "utf8",
    });
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}, 120_000);

test("a very long owner, name and display name still pass the rendered repository's format check", async () => {
  // The rendered repository runs Biome on itself; a name that pushes a line past the width would turn every run red.
  const owner = "o".repeat(39);
  const name = "n".repeat(100);
  const displayName = "D".repeat(100);
  for (const [web, mobile] of [
    [true, true],
    [false, true],
    [true, false],
  ] as const) {
    const expo = { owner: "e".repeat(64), projectId: "1234abcd-0000-4000-8000-000000000000" };
    const files = await renderTemplate({ ...input, owner, name, displayName, web, mobile, expo });
    const scratch = mkdtempSync(join(tmpdir(), "rendered-"));
    try {
      for (const file of files) {
        mkdirSync(dirname(join(scratch, file.path)), { recursive: true });
        writeFileSync(join(scratch, file.path), file.bytes);
      }
      // The factory's own Biome, run with the template's own configuration.
      const result = spawnSync("npx", ["biome", "check", `--config-path=${scratch}`, scratch], {
        cwd: join(import.meta.dirname, ".."),
        encoding: "utf8",
      });
      expect(result.stdout + result.stderr, `web=${web}`).toContain("Checked");
      expect(result.status, `web=${web}\n${result.stdout}${result.stderr}`).toBe(0);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
}, 120_000);
