import type { ChangeType } from "../delivery/conventional.ts";

// Releases cut from merged jobs, following semantic-release's rules for Conventional Commits: a feature raises the
// minor version, a fix, performance change or revert the patch version, anything else alone makes no release. A major
// version is only ever chosen by the person.

export type ReleaseItem = {
  jobId: string;
  title: string;
  changeType: ChangeType;
  pullRequestUrl: string | null;
  pullRequestNumber: number | null;
};

export type Bump = "major" | "minor" | "patch";

const version = /^(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/;

export function bumpFor(items: readonly Pick<ReleaseItem, "changeType">[]): Bump | null {
  if (items.some((item) => item.changeType === "feat")) {
    return "minor";
  }

  return items.some((item) => ["fix", "perf", "revert"].includes(item.changeType)) ? "patch" : null;
}

/** The next version. The first release is 1.0.0, as semantic-release does. */
export function nextVersion(last: string | null, bump: Bump): string {
  if (!last) {
    return "1.0.0";
  }

  const match = version.exec(last);

  if (!match) {
    throw new Error("The last release has no valid version");
  }

  const [major, minor, patch] = match.slice(1).map(Number);

  return bump === "major"
    ? `${major + 1}.0.0`
    : bump === "minor"
      ? `${major}.${minor + 1}.0`
      : `${major}.${minor}.${patch + 1}`;
}

const sections: [string, ChangeType[]][] = [
  ["Features", ["feat"]],
  ["Bug Fixes", ["fix"]],
  ["Performance Improvements", ["perf"]],
  ["Reverts", ["revert"]],
  ["Other Changes", ["refactor", "docs", "test", "build", "ci", "chore", "style"]],
];

function line(item: ReleaseItem): string {
  const title = item.title.replace(/[\r\n]+/g, " ").trim();
  const link =
    item.pullRequestNumber && item.pullRequestUrl ? ` ([#${item.pullRequestNumber}](${item.pullRequestUrl}))` : "";
  return `* ${title}${link}`;
}

/** Release notes in the shape semantic-release writes them. */
export function releaseNotes(next: string, date: Date, items: readonly ReleaseItem[]): string {
  const parts = [`## ${next} (${date.toISOString().slice(0, 10)})`];

  for (const [heading, types] of sections) {
    const matching = items.filter((item) => types.includes(item.changeType));

    if (matching.length) {
      parts.push(`### ${heading}`, matching.map(line).join("\n"));
    }
  }

  return parts.join("\n\n") + "\n";
}
