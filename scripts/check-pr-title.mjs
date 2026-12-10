#!/usr/bin/env node
import { commitMessageProblems, isConventionalHeader } from "../src/delivery/conventional.ts";

// The title comes from the environment, never from shell interpolation.
const title = process.env.PR_TITLE ?? "";
const problems = commitMessageProblems(title);

if (!isConventionalHeader(title) || problems.length) {
  console.error("The pull request title must be a Conventional Commit header, such as \"feat: add login\".");

  for (const problem of problems) {
    console.error(`- ${problem}`);
  }

  process.exitCode = 1;
} else {
  console.log("Pull request title is valid.");
}
