import { z } from "zod";

// Decisions and notes for a repository. Agents record decisions through FACTORY_DECISIONS_FILE; people add notes and
// decisions on the Reference page. Every later job in the repository reads the newest ones. Loaded by the worker, so
// keep it type-strip safe.

export const maxDecisionsPerJob = 5;
export const maxKnowledgeBytes = 24_576;

export const agentDecision = z
  .object({
    title: z.string().trim().min(1).max(200),
    context: z.string().trim().max(2_000).default(""),
    decision: z.string().trim().min(1).max(2_000),
    consequences: z.string().trim().max(2_000).default(""),
  })
  .strict();

export const agentDecisions = z.array(agentDecision).max(maxDecisionsPerJob);

export type AgentDecision = z.output<typeof agentDecision>;

export type KnowledgeEntry = {
  kind: "decision" | "note";
  title: string;
  context: string;
  decision: string;
  consequences: string;
  createdAt: number;
};

function day(at: number): string {
  return new Date(at).toISOString().slice(0, 10);
}

function block(entry: KnowledgeEntry): string {
  if (entry.kind === "note") {
    return [`## Note: ${entry.title}`, entry.decision].join("\n\n");
  }

  return [
    `## Decision (${day(entry.createdAt)}): ${entry.title}`,
    entry.context && `Context: ${entry.context}`,
    `Decision: ${entry.decision}`,
    entry.consequences && `Consequences: ${entry.consequences}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

/**
 * The text agents read before working: the newest entries first, whole entries only, at most 24 KB (an entry that
 * does not fit is skipped). Returns "" when there is nothing to read.
 */
export function knowledgeText(entries: readonly KnowledgeEntry[]): string {
  const encoder = new TextEncoder();
  const header =
    "These decisions and notes were recorded for this repository by earlier jobs and by the person. " +
    "Follow them unless the task says otherwise; if your work changes one, record a new decision.";
  const parts: string[] = [];
  let size = encoder.encode(header).byteLength;

  for (const entry of entries) {
    const text = block(entry);
    const bytes = encoder.encode(text).byteLength + 2;

    if (size + bytes > maxKnowledgeBytes) {
      continue;
    }

    parts.push(text);
    size += bytes;
  }

  return parts.length ? [header, ...parts].join("\n\n") : "";
}

export function decisionSlug(title: string): string {
  const slug = title
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/, "");
  return slug || "decision";
}

/** The file name and Markdown the worker adds to the job's branch under .factory/decisions/. */
export function decisionFile(decision: AgentDecision, at: number, jobId: string): { name: string; content: string } {
  return {
    name: `${day(at)}-${decisionSlug(decision.title)}.md`,
    content:
      [
        `# ${decision.title}`,
        `Recorded ${day(at)} by the software factory, job \`${jobId}\`.`,
        "## Context",
        decision.context || "Not given.",
        "## Decision",
        decision.decision,
        "## Consequences",
        decision.consequences || "Not given.",
      ].join("\n\n") + "\n",
  };
}

export const decisionsPrompt =
  "Before you finish, record what later jobs in this repository should know: each choice " +
  "you made that they should follow (a library, a pattern, a data format, a rule) and each convention you found that " +
  "is not obvious from the code (how to build or test it, where things go). Write a JSON array to the file named in " +
  `the FACTORY_DECISIONS_FILE environment variable, at most ${maxDecisionsPerJob} items, each ` +
  '{"title", "context", "decision", "consequences"} in plain words. Do not repeat an entry you were already given, ' +
  "summarise your work or include secrets. To change an earlier entry, use its exact title. Leave the file alone " +
  "only when there is nothing to record.";
