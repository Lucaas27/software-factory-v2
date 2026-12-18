import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { vendoredPlaybooks } from "./catalog.ts";

export type PlaybookDocument = {
  id: string;
  title: string;
  // Which jobs get it, in plain words.
  appliesTo: string;
  content: string;
  source: string | null;
};

const maxBytes = 64 * 1024;

async function read(path: string): Promise<string> {
  try {
    const text = await readFile(path, "utf8");
    return text.length > maxBytes ? `${text.slice(0, maxBytes)}\n…` : text;
  } catch {
    return "";
  }
}

/** The rules the planner follows when it designs a product, trimmed. Empty when the file is missing. */
export async function readDesignPlaybook(directory: string): Promise<string> {
  return (await read(join(directory, "design.md"))).trim();
}

/** The rules for jobs in app repositories, trimmed. Empty when the file is missing. */
export async function readAppPlaybook(directory: string): Promise<string> {
  return (await read(join(directory, "app.md"))).trim();
}

/** The playbooks that ship with the factory, read from its `playbook/` folder. Missing files come back empty. */
export async function readBuiltInPlaybooks(directory: string): Promise<PlaybookDocument[]> {
  const factory = await read(join(directory, "default.md"));
  const design = await read(join(directory, "design.md"));
  const app = await read(join(directory, "app.md"));
  const source = (await read(join(directory, "vendor", "pstack", "SOURCE.md"))).trim() || null;
  const vendored = await Promise.all(
    Object.entries(vendoredPlaybooks).map(async ([type, entry]) => ({
      id: `pstack-${type}`,
      title: entry!.title,
      appliesTo: `${type} jobs, after the factory playbook`,
      content: await read(join(directory, "vendor", "pstack", entry!.file)),
      source,
    })),
  );

  return [
    { id: "factory", title: "Factory playbook", appliesTo: "every job", content: factory, source: null },
    {
      id: "design",
      title: "Design playbook",
      appliesTo: "the planner, when it designs a product",
      content: design,
      source: null,
    },
    { id: "app", title: "App playbook", appliesTo: "jobs in app repositories", content: app, source: null },
    ...vendored,
  ];
}
