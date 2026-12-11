import type { ChangeType } from "../delivery/conventional.ts";

// Which playbooks an agent gets. Shared by the worker (which reads them from disk) and the dashboard (which shows them).

export const vendoredPlaybooks: Partial<Record<ChangeType, { file: string; title: string }>> = {
  feat: { file: "feature.md", title: "PStack feature playbook" },
  fix: { file: "bug-fix.md", title: "PStack bug-fix playbook" },
};

export const vendoredNote = "This is a reference from another tool. Follow the steps that make sense in this "
  + "workspace. Skills, subagents and commands it names may not exist here: skip those parts. The factory's own rules "
  + "above win wherever they differ.";

// Instructions for one repository, written on the Playbooks page. Agents in that repository's jobs read them.
export const maxRepositoryPlaybookLength = 20_000;
