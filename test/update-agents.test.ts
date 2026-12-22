import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { latestVersions, updateDockerfile } from "../scripts/update-agents.mjs";

const dockerfile = [
  "FROM node:24",
  "ARG CLAUDE_CODE_VERSION=2.1.355",
  "ARG CODEX_VERSION=0.177.1",
  "ARG COPILOT_VERSION=1.0.125",
  "ARG FLUTTER_VERSION=3.50.3",
  "",
].join("\n");
const same = { CLAUDE_CODE_VERSION: "2.1.355", CODEX_VERSION: "0.177.1", COPILOT_VERSION: "1.0.125" };

test("raises only the agents that have a newer version, and names them in the commit message", () => {
  const { text, message } = updateDockerfile(dockerfile, {
    ...same,
    CLAUDE_CODE_VERSION: "2.1.1000",
    COPILOT_VERSION: "1.1.0",
  });

  expect(text).toBe(dockerfile.replace("2.1.355", "2.1.1000").replace("1.0.125", "1.1.0"));
  expect(message).toBe("build: update Claude Code to 2.1.1000, Copilot to 1.1.0");
});

test("changes nothing when every version is current or the registry went back to an older one", () => {
  for (const latest of [same, { ...same, CLAUDE_CODE_VERSION: "2.1.99" }]) {
    expect(updateDockerfile(dockerfile, latest)).toEqual({ text: dockerfile, message: "" });
  }
});

test("refuses a Dockerfile without the versions it should raise", () => {
  expect(() => updateDockerfile("FROM node:24\n", same)).toThrow("CLAUDE_CODE_VERSION");
});

test("takes only plain release versions from the registry", async () => {
  const answer = (version: string) => async () => new Response(JSON.stringify({ version }));

  expect(await latestVersions(answer("3.0.1"))).toEqual({
    CLAUDE_CODE_VERSION: "3.0.1",
    CODEX_VERSION: "3.0.1",
    COPILOT_VERSION: "3.0.1",
  });
  await expect(latestVersions(answer("3.0.1-beta.1"))).rejects.toThrow("not a release version");
  await expect(latestVersions(answer("1.0.0\nRUN bad"))).rejects.toThrow("not a release version");
  await expect(latestVersions(async () => new Response("no", { status: 503 }))).rejects.toThrow("503");
});

test("the real Dockerfile has a version for every agent", () => {
  const text = readFileSync("Dockerfile", "utf8");
  const zero = { CLAUDE_CODE_VERSION: "0.0.0", CODEX_VERSION: "0.0.0", COPILOT_VERSION: "0.0.0" };

  expect(updateDockerfile(text, zero).text).toBe(text);
});
