#!/usr/bin/env node
// Starts goals in the factory from a terminal, reads them and replies to the planner. Approving stays in the dashboard
// and Slack. It uses only Node's own modules, so it can be linked onto the PATH.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const usage = `Usage:
  factory start new "<what it should do and look like>"
  factory start <repository> "<what it should do and look like>"
  factory list
  factory show <goal id>
  factory reply <goal id> "<answer or change>"

Use - as the text to read it from standard input. Add --json for the raw answer.

Settings: ~/.config/software-factory/client.json holds { "url": "http://127.0.0.1:3000", "token": "..." }.
FACTORY_CLIENT_CONFIG names another file.`;

function fail(message) {
  console.error(message);
  process.exit(1);
}

function settings() {
  const file = process.env.FACTORY_CLIENT_CONFIG || join(homedir(), ".config", "software-factory", "client.json");

  try {
    const { url, token } = JSON.parse(readFileSync(file, "utf8"));

    if (typeof url === "string" && typeof token === "string") {
      return { url: url.replace(/\/$/, ""), token };
    }
  } catch {
    // Said below: the reason could quote the file, which holds the token.
  }

  return fail(`Cannot read the factory settings in ${file}. See docs/deployment.md.`);
}

async function call(path, body) {
  const { url, token } = settings();
  let response;

  try {
    response = await fetch(`${url}/api/v1/client/goals${path}`, {
      method: body ? "POST" : "GET",
      headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    return fail(`The factory does not answer at ${url}.${body ? " Check factory list before trying again." : ""}`);
  }

  const answer = await response.json().catch(() => null);

  if (!response.ok || !answer) {
    return fail(answer?.error?.message ?? `The factory answered ${response.status}.`);
  }

  return answer;
}

const progressWords = {
  waiting: "waiting for the goal before it",
  discussing: "being discussed",
  planning: "being planned",
  plan_ready: "ready for you to approve",
  plan_failed: "planning failed: reply to have it tried again",
  running: "being built",
  needs_review: "needs you",
  done: "done",
  cancelled: "cancelled",
};
const words = (progress) => progressWords[progress] ?? progress;
const jobLine = (job) => `  #${job.number} ${job.title} (${job.state})${job.pullRequest ? ` ${job.pullRequest}` : ""}`;

function show(goal) {
  const lines = [goal.title, `Status: ${goal.question ? "the planner has a question" : words(goal.progress)}`];

  if (goal.repository) {
    lines.push(`Repository: ${goal.repository}`);
  }

  lines.push(`Goal: ${goal.links.goal}`);
  for (const [name, link] of [
    ["Design", goal.links.design],
    ["Staging website", goal.links.stagingWeb],
    ["Staging phone app", goal.links.stagingPhone],
  ]) {
    if (link) {
      lines.push(`${name}: ${link}`);
    }
  }

  if (goal.question) {
    lines.push("", "The planner asks:", goal.question.text);
    if (goal.question.secrets.length) {
      lines.push(`It wants secret values (${goal.question.secrets.join(", ")}): give them in the dashboard only.`);
    }
  } else if (goal.plannerSays && goal.state === "draft") {
    lines.push("", "The planner says:", goal.plannerSays);
  }

  if (goal.plan && goal.state === "draft") {
    lines.push("", "Brief:", goal.plan.brief, "", "Steps:");
    lines.push(...goal.plan.steps.map((step, index) => `${index + 1}. ${step.title}\n   ${step.description}`));
  }

  for (const child of goal.goals) {
    lines.push("", `${child.title}: ${words(child.progress)}`, `  ${child.link}`, ...child.jobs.map(jobLine));
  }

  if (goal.jobs.length) {
    lines.push("", "Jobs:", ...goal.jobs.map(jobLine));
  }

  if (goal.progress === "plan_ready" && !goal.question) {
    lines.push("", "Approve it in Slack or at the goal link.");
  }

  return lines.join("\n");
}

const args = process.argv.slice(2);
const json = args.includes("--json");
const [command, ...rest] = args.filter((arg) => arg !== "--json");
const print = (answer, text) => console.log(json ? JSON.stringify(answer, null, 2) : text(answer));
const typed = (text) => (text === "-" ? readFileSync(0, "utf8") : text).trim();

if (command === "start" && rest.length === 2) {
  const answer = await call("", { product: rest[0], description: typed(rest[1]) });
  print(answer, (goal) => `Planning: ${goal.title}\nGoal: ${goal.links.goal}\nID: ${goal.id}`);
} else if (command === "list" && rest.length === 0) {
  print(await call(""), ({ goals }) =>
    goals.length
      ? goals
          .map(
            (goal) =>
              `${goal.id}  ${goal.title}${goal.repository ? ` [${goal.repository}]` : ""}: ${words(goal.progress)}`,
          )
          .join("\n")
      : "No goals.",
  );
} else if (command === "show" && rest.length === 1) {
  print(await call(`/${encodeURIComponent(rest[0])}`), show);
} else if (command === "reply" && rest.length === 2) {
  const answer = await call(`/${encodeURIComponent(rest[0])}/messages`, { text: typed(rest[1]) });
  print(
    answer,
    (goal) => `${goal.answered ? "Answered the planner." : "Sent to the planner."}\nGoal: ${goal.links.goal}`,
  );
} else {
  console.log(usage);
  process.exit(command === undefined || command === "help" || command === "--help" ? 0 : 1);
}
