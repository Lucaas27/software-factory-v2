#!/usr/bin/env node
// The local worker's check: the agent must have left something to review, either commits after the base commit or
// changes it did not commit yet. It does not run the project's tests; the playbook asks the agent to do that.
import { execFileSync } from "node:child_process";

const [workspace, base] = process.argv.slice(2);

if (!workspace || !/^[0-9a-f]{40,64}$/.test(base ?? "")) {
  console.error("Usage: local-verify.mjs <workspace> <baseCommit>");
  process.exit(2);
}

const git = (args) => execFileSync("git", ["-C", workspace, ...args], { encoding: "utf8" }).trim();
const commits = Number(git(["rev-list", "--count", `${base}..HEAD`]));
const uncommitted = git(["status", "--porcelain"]).length > 0;

if (commits > 0 || uncommitted) {
  console.log(`The agent left ${commits} commit(s)${uncommitted ? " and uncommitted changes" : ""}.`);
  process.exit(0);
}

console.error("The agent changed nothing.");
process.exit(1);
