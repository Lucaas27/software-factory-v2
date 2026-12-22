#!/usr/bin/env node
// Raises the agents' versions in the Dockerfile to their newest releases and prints the commit message, or nothing when
// all are current. .github/workflows/update-agents.yml runs it every night; see docs/deployment.md.
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const agents = [
  { arg: "CLAUDE_CODE_VERSION", name: "Claude Code", package: "@anthropic-ai/claude-code" },
  { arg: "CODEX_VERSION", name: "Codex", package: "@openai/codex" },
  { arg: "COPILOT_VERSION", name: "Copilot", package: "@github/copilot" },
];

const release = /^\d+\.\d+\.\d+$/;

function newer(a, b) {
  const [left, right] = [a, b].map((version) => version.split(".").map(Number));
  const index = left.findIndex((part, i) => part !== right[i]);

  return index >= 0 && left[index] > right[index];
}

/** The version npm calls "latest" for each agent. Anything but a plain release number is refused. */
export async function latestVersions(fetcher = fetch) {
  const entries = await Promise.all(
    agents.map(async (agent) => {
      const response = await fetcher(`https://registry.npmjs.org/${agent.package}/latest`, {
        signal: AbortSignal.timeout(30_000),
      });

      if (!response.ok) {
        throw new Error(`npm answered ${response.status} for ${agent.package}`);
      }

      const { version } = await response.json();

      if (typeof version !== "string" || !release.test(version)) {
        throw new Error(`${agent.package}: ${JSON.stringify(version)} is not a release version`);
      }

      return [agent.arg, version];
    }),
  );

  return Object.fromEntries(entries);
}

/** The Dockerfile with every older version raised, and the commit message ("" when nothing changed). */
export function updateDockerfile(text, latest) {
  const raised = [];
  let updated = text;

  for (const { arg, name } of agents) {
    const line = new RegExp(`^ARG ${arg}=(\\d+\\.\\d+\\.\\d+)$`, "m");
    const current = line.exec(updated)?.[1];

    if (!current) {
      throw new Error(`The Dockerfile has no ${arg}`);
    }

    if (newer(latest[arg], current)) {
      updated = updated.replace(line, `ARG ${arg}=${latest[arg]}`);
      raised.push(`${name} to ${latest[arg]}`);
    }
  }

  return { text: updated, message: raised.length ? `build: update ${raised.join(", ")}` : "" };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { text, message } = updateDockerfile(readFileSync("Dockerfile", "utf8"), await latestVersions());

  if (message) {
    writeFileSync("Dockerfile", text);
    console.log(message);
  }
}
