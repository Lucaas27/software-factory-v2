// What the audit log can be narrowed to: each type covers the actions starting with its prefixes. Browser-safe.
export const auditTypes = {
  job: { label: "Jobs", prefixes: ["job", "work"] },
  goal: { label: "Goals", prefixes: ["goal"] },
  lead: { label: "Lead agent", prefixes: ["lead"] },
  delivery: { label: "Pull requests and releases", prefixes: ["delivery", "release"] },
  repository: { label: "Repositories", prefixes: ["repository"] },
  reference: { label: "Reference", prefixes: ["reference"] },
  settings: { label: "Settings", prefixes: ["settings", "token", "worker", "connection"] },
} as const;

export type AuditType = keyof typeof auditTypes;
