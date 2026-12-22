import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { parse } from "yaml";

type Job = {
  needs?: string[];
  if?: string;
  environment?: string;
  steps?: { run?: string; env?: Record<string, string> }[];
};
const ci = parse(readFileSync(".github/workflows/ci.yml", "utf8")) as {
  on: Record<string, unknown>;
  jobs: Record<string, Job>;
};
const compose = parse(readFileSync("compose.yaml", "utf8"), { merge: true }) as {
  services: Record<string, { build?: { args?: Record<string, string> }; env_file?: { path: string }[] }>;
};

test("the deploy runs only for main (a push, or CI started on it), after every other job that runs for it passed", () => {
  const deploy = ci.jobs.deploy!;
  // A job that runs only for pull requests is skipped on main, and needing it would skip the deploy too.
  const others = Object.entries(ci.jobs)
    .filter(([name, job]) => name !== "deploy" && job.if !== "github.event_name == 'pull_request'")
    .map(([name]) => name);

  expect(others).toContain("checks");
  expect(others).not.toContain("pr-title");

  expect(deploy.if).toBe(
    "(github.event_name == 'push' || github.event_name == 'workflow_dispatch') && github.ref == 'refs/heads/main'",
  );
  expect([...(deploy.needs ?? [])].sort()).toEqual(others.sort());
  // Its secrets live in an environment GitHub only opens to main.
  expect(deploy.environment).toBe("factory-production");
});

test("CI keeps only its three triggers, so the deploy can never run for anything else", () => {
  expect(Object.keys(ci.on).sort()).toEqual(["pull_request", "push", "workflow_dispatch"]);
  expect(ci.on.push).toEqual({ branches: ["main"] });
});

test("the nightly agent update reaches main only after CI passed on it, and never by force", () => {
  const update = parse(readFileSync(".github/workflows/update-agents.yml", "utf8")) as { jobs: Record<string, Job> };
  const scripts = (update.jobs.update!.steps ?? []).map((step) => step.run ?? "");
  const checked = scripts.findIndex((script) => script.includes('[ "$result" = success ] ||'));
  const merged = scripts.findIndex((script) => script.includes("refs/heads/main"));

  expect(update.jobs.update!.if).toBe("github.ref == 'refs/heads/main'");
  expect(checked).toBeGreaterThan(-1);
  expect(merged).toBeGreaterThan(checked);
  expect(scripts[merged]).not.toMatch(/--force|\+HEAD/);
});

test("the deploy step never prints its secrets", () => {
  const steps = ci.jobs.deploy!.steps ?? [];
  const script = steps.map((step) => step.run ?? "").join("\n");

  expect(script).not.toMatch(/echo[^\n]*\$\{?DEPLOY_SECRET/);
  expect(script).not.toContain("set -x");
  for (const step of steps) {
    for (const value of Object.values(step.env ?? {})) {
      expect(value.startsWith("${{ secrets.") || !/secret/i.test(value)).toBe(true);
    }
  }
});

test("the deploy request needs no Cloudflare service token, only the signed body", () => {
  const steps = ci.jobs.deploy!.steps ?? [];
  const everything = JSON.stringify(steps);

  expect(everything).not.toMatch(/ACCESS_CLIENT|CF-Access/i);
  expect(everything).toContain("x-factory-signature");
});

test("the image carries the commit it was built from", () => {
  const dockerfile = readFileSync("Dockerfile", "utf8");

  expect(dockerfile).toMatch(/ARG FACTORY_COMMIT=unknown\nENV FACTORY_COMMIT=\$\{FACTORY_COMMIT\}/);
  // Last, so a new commit rebuilds only this layer.
  expect(dockerfile.trimEnd().split("\n").slice(-4).join("\n")).toContain("ENV FACTORY_COMMIT");
  for (const name of ["prepare", "factory"]) {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: Compose's own variable syntax, not a template.
    expect(compose.services[name]!.build?.args?.FACTORY_COMMIT).toBe("${FACTORY_COMMIT:-unknown}");
  }
  expect(readFileSync("scripts/deploy.sh", "utf8")).toMatch(
    /export FACTORY_COMMIT="\$new"\n[^\n]*\n?\s*docker compose build/,
  );
});

test("only the dashboard reads the deploy secret", () => {
  const reads = (name: string) => (compose.services[name]!.env_file ?? []).map((file) => file.path);

  expect(reads("factory")).toContain("deploy.env");
  for (const name of ["worker", "gateway", "prepare"]) {
    expect(reads(name)).not.toContain("deploy.env");
  }
});

test("the deploy secret's file is never committed or copied into the image", () => {
  const lines = (file: string) => readFileSync(file, "utf8").split("\n");

  expect(lines(".gitignore")).toContain("deploy.env");
  expect(lines(".dockerignore")).toContain("*.env");
});
