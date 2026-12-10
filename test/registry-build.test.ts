import { expect, test } from "vitest";
import { readFileSync } from "node:fs";
import { installCommand } from "../scripts/install-dependencies.mjs";

test("registry authentication is scoped to the intended host and excluded from arguments", () => {
  const token = "synthetic-token";

  const command = installCommand({ PATH: "/usr/bin" }, token);

  expect(command.command).toBe("npm");
  expect(command.args).toEqual(["ci", "--no-audit", "--ignore-scripts"]);
  expect(command.args.join(" ")).not.toContain(token);
  expect(command.env["npm_config_//npm.cloudsmith.ajb.tools/:_authToken"]).toBe(token);
  expect(command.env.npm_config_audit).toBe("false");
  expect(command.env.npm_config_registry).toBe("https://npm.cloudsmith.ajb.tools/opsreg/");
  expect(command.env.npm_config_replace_registry_host).toBe("npmjs");
});

test("missing tokens are optional, but invalid supplied tokens fail closed", () => {
  const command = installCommand({ PATH: "/usr/bin" }, undefined);

  expect(command.env["npm_config_//npm.cloudsmith.ajb.tools/:_authToken"]).toBeUndefined();
  expect(command.env.npm_config_registry).toBe("https://registry.npmjs.org/");
  expect(() => installCommand({}, "")).toThrow(/invalid/);
  expect(() => installCommand({}, "token\nextra")).toThrow(/invalid/);
  expect(() => installCommand({}, "x".repeat(4097))).toThrow(/invalid/);
});

test("the lockfile resolves dependencies through the public npm registry", () => {
  const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8")) as {
    packages: Record<string, { resolved?: string }>;
  };
  const resolved = Object.values(lock.packages).flatMap((entry) =>
    entry.resolved ? [entry.resolved] : [],
  );

  expect(resolved.length).toBeGreaterThan(0);
  expect(resolved.every((url) => new URL(url).origin === "https://registry.npmjs.org")).toBe(true);
});
