import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { maxRepositoryPlaybookLength } from "../src/playbook/catalog.ts";
import { readAppPlaybook, readBuiltInPlaybooks } from "../src/playbook/files.ts";

const playbookDirectory = join(process.cwd(), "playbook");

test("the app playbook states the hard rules in a short text", async () => {
  const app = await readAppPlaybook(playbookDirectory);
  expect(app.length).toBeGreaterThan(0);
  expect(app.length).toBeLessThanOrEqual(maxRepositoryPlaybookLength);
  expect(app.split("\n").length).toBeLessThanOrEqual(120);
  for (const phrase of [
    "failing test",
    "design/",
    "npm run check",
    "src/features/<feature>/",
    "*.logic.ts",
    "packages/shared",
    "zod",
    "migrations",
    "@app/shared/dev",
    "mailer",
    "docs:",
    "style:",
  ]) {
    expect(app, phrase).toContain(phrase);
  }
  // Feature code reaches @app/shared/dev behind devEnabled(), so the text must not say production never imports it.
  expect(app).not.toMatch(/production code never imports/i);
  expect(app).toContain("devEnabled()");
  expect(app).toContain("after-<screen>.png");
  expect(await readAppPlaybook(join(tmpdir(), "missing-playbooks"))).toBe("");
});

test("the app playbook is listed with the built-in playbooks", async () => {
  const entry = (await readBuiltInPlaybooks(playbookDirectory)).find((playbook) => playbook.id === "app");
  expect(entry).toMatchObject({
    title: "App playbook",
    appliesTo: "jobs in app repositories",
    source: null,
  });
  expect(entry?.content.trim()).toBe(await readAppPlaybook(playbookDirectory));
});

test("the template's AGENTS.md is short and names the same rules", () => {
  const agents = readFileSync(join(process.cwd(), "templates/app/AGENTS.md"), "utf8");
  expect(agents.split("\n").length).toBeLessThanOrEqual(50);
  expect(agents).not.toMatch(/dev-only/i);
  expect(agents).toContain("devEnabled()");
  for (const phrase of [
    "failing test",
    "design/",
    "npm run check",
    "*.logic.ts",
    "packages/shared",
    "docs:",
    "style:",
  ]) {
    expect(agents, phrase).toContain(phrase);
  }
});

test("factory CI checks the template in its own job", () => {
  const ci = readFileSync(join(process.cwd(), ".github/workflows/ci.yml"), "utf8");
  expect(ci).toMatch(/\n {2}template:\n/);
  expect(ci).toContain("cd templates/app && npm ci --no-audit --ignore-scripts && npm run check");
});
