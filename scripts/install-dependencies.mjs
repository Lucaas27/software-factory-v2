import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const registryTokenKey = "npm_config_//npm.cloudsmith.ajb.tools/:_authToken";
const secretPath = "/run/secrets/factory_npm_token";
const publicRegistry = "https://registry.npmjs.org/";
const privateRegistry = "https://npm.cloudsmith.ajb.tools/opsreg/";

export function installCommand(environment, token) {
  const env = {
    ...environment,
    npm_config_audit: "false",
    npm_config_userconfig: "/nonexistent/user-config",
    npm_config_globalconfig: "/nonexistent/global-config",
    npm_config_registry: token === undefined ? publicRegistry : privateRegistry,
    npm_config_replace_registry_host: "npmjs",
  };

  if (token !== undefined) {
    if (token.length === 0 || token.length > 4096 || /[\s\0]/.test(token)) {
      throw new Error("The registry token is empty or invalid");
    }

    env[registryTokenKey] = token;
  }

  return {
    command: "npm",
    args: ["ci", "--no-audit", "--ignore-scripts"],
    env,
  };
}

async function main() {
  let token;

  try {
    token = await readFile(secretPath, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw error;
    }
  }

  const { command, args, env } = installCommand(process.env, token);
  const result = spawnSync(command, args, { env, stdio: "inherit" });

  if (result.error) {
    throw result.error;
  }

  if (result.signal) {
    throw new Error(`Dependency installation terminated by ${result.signal}`);
  }

  process.exitCode = result.status ?? 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    await main();
  } catch (error) {
    console.error("Dependency installation failed.", error.message);
    process.exitCode = 1;
  }
}
