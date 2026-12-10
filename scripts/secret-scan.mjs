#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// Well-known credential shapes. This is a tripwire for accidents, not a full scanner.
export const rules = [
  { name: "private key block", pattern: /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/ },
  { name: "GitHub token", pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,})\b/ },
  { name: "Anthropic key", pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}/ },
  { name: "OpenAI key", pattern: /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}/ },
  { name: "AWS access key ID", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { name: "Slack token", pattern: /\bxox[abprs]-[A-Za-z0-9-]{20,}/ },
  { name: "Bitbucket app password URL", pattern: /https?:\/\/[^\s/:@]+:[^\s/@]{8,}@(?:bitbucket|github)\.[a-z]+/i },
  { name: "factory worker credential", pattern: /\bworker_[A-Za-z0-9_-]{43}\b/ },
  { name: "factory enrollment token", pattern: /\benroll_[A-Za-z0-9_-]{43}\b/ },
];

/** Returns findings for one line. The finding never contains the matched text. */
export function scanLine(line) {
  return rules.filter((rule) => rule.pattern.test(line)).map((rule) => rule.name);
}

export function scanText(text, label) {
  const findings = [];

  text.split(/\r?\n/).forEach((line, index) => {
    for (const name of scanLine(line)) {
      findings.push({ where: `${label}:${index + 1}`, name });
    }
  });

  return findings;
}

function git(args) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
}

function scanFiles() {
  const findings = [];

  for (const file of git(["ls-files", "-z"]).split("\0").filter(Boolean)) {
    let text;

    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }

    if (text.includes("\0") || file === "package-lock.json") {
      continue;
    }

    findings.push(...scanText(text, file));
  }

  return findings;
}

// Scans only the lines a range adds, so a deleted secret that was already pushed is reported by the range
// that introduced it, not forever.
function scanHistory(range) {
  const findings = [];
  const log = git(["log", "-p", "--no-color", "--unified=0", "--format=commit %H", range]);
  let commit = "?";

  for (const line of log.split("\n")) {
    if (line.startsWith("commit ")) {
      commit = line.slice(7, 19);
    } else if (line.startsWith("+") && !line.startsWith("+++")) {
      for (const name of scanLine(line.slice(1))) {
        findings.push({ where: `commit ${commit}`, name });
      }
    }
  }

  return findings;
}

function main(argv) {
  const rangeIndex = argv.indexOf("--history");
  const range = rangeIndex === -1 ? undefined : argv[rangeIndex + 1];
  const findings = [...scanFiles(), ...(range ? scanHistory(range) : [])];

  for (const finding of findings) {
    console.error(`Possible secret (${finding.name}) at ${finding.where}`);
  }

  if (findings.length) {
    console.error("Remove the value, rotate the credential if it was real, and commit the fix.");
    process.exitCode = 1;
  } else {
    console.log("No secrets found.");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2));
}
