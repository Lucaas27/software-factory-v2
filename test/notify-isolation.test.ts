import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { parse } from "yaml";
import { agentEnvironment } from "../src/workers/local.ts";

// A dummy value, never a real address.
const dummy = "https://hooks.slack.com/services/T000/B000/dummy-compose-check";

type EnvFile = string | { path: string; required?: boolean };
type Service = { env_file?: EnvFile | EnvFile[]; environment?: Record<string, string> | string[] };
const { services } = parse(readFileSync("compose.yaml", "utf8"), { merge: true }) as {
  services: Record<string, Service>;
};
const files = (name: string) =>
  [services[name]?.env_file ?? []].flat().map((entry) => (typeof entry === "string" ? entry : entry.path));

test("only the dashboard service reads the file that holds the Slack settings", () => {
  const readers = Object.keys(services).filter((name) => files(name).includes("notify.env"));

  expect(readers).toEqual(["factory"]);
});

test("the shared .env file is not the place for Slack settings, and the worker and gateway never get the other file", () => {
  expect(files("worker")).not.toContain("notify.env");
  expect(files("gateway")).not.toContain("notify.env");
  expect(files("prepare")).not.toContain("notify.env");
});

test("no service other than the dashboard names a Slack setting in its environment", () => {
  for (const [name, service] of Object.entries(services)) {
    if (name === "factory") {
      continue;
    }

    expect(JSON.stringify(service.environment ?? {}), name).not.toContain("NOTIFY_SLACK");
  }
});

test("a worker's agent environment is an allowlist, so a Slack address in the process never reaches it", () => {
  const before = { ...process.env };
  process.env.FACTORY_NOTIFY_SLACK_ENABLED = "true";
  process.env.FACTORY_NOTIFY_SLACK_WEBHOOK_URL = dummy;

  try {
    for (const provider of ["claude", "codex", "copilot"] as const) {
      const env = agentEnvironment(provider, "/tmp/home", "/usr/bin");

      expect(JSON.stringify(env)).not.toContain("slack");
      expect(Object.keys(env).filter((key) => key.includes("NOTIFY"))).toEqual([]);
    }
  } finally {
    process.env = before;
  }
});

test("the local launcher drops Slack settings and the deploy secret for worker and gateway processes", () => {
  const launcher = readFileSync("scripts/local.mjs", "utf8");

  expect(launcher).toMatch(/if \(workerOnly \|\| gatewayOnly\)[\s\S]{0,300}FACTORY_NOTIFY_SLACK_/);
  expect(launcher).toMatch(/if \(workerOnly \|\| gatewayOnly\)[\s\S]{0,300}FACTORY_DEPLOY_SECRET/);
});
