import type { z } from "zod";
import type { AgentModel, ModelDefault } from "../../agents/model-names";
import type { AuditType } from "../../audit-types";
import type { ChangeType } from "../../delivery/conventional";
import type { Job } from "../../jobs/model";
import type { Repository } from "../../repositories/model";
import type { Protection } from "../../secrets/protect";
import type { AppOverview, CloudflareFacts } from "../../server/app-overview";
import type { Connection, connectionInput, ToolInfo } from "../../storage/connections";
import { sessionFetch } from "../session-fetch";

export type Page<T> = {
  items: T[];
  nextCursor: string | null;
};

export type NewJob = {
  repositoryId: string;
  title: string;
  description: string;
  provider: "claude" | "codex" | "copilot";
  workerId: null;
  changeType: ChangeType;
  model?: string;
  effort?: string;
  // Kept in Plan: no worker claims it until a person releases it.
  held?: boolean;
  // Shown in Slack alerts. Typed on purpose; never made from the title or description.
  slackSummary?: string;
  // Jobs that must be done before a worker may claim this one.
  dependsOn?: string[];
  // Held in memory until the job is created. The server seals them and never returns a value.
  environment?: { name: string; value: string }[];
};

export type NewRepository = {
  provider: "github" | "bitbucket";
  owner: string;
  name: string;
  defaultBranch: string;
  deliveryMode?: "inherit" | "manual" | "open_pr" | "auto_merge";
};

export class DashboardApiError extends Error {
  constructor(
    public readonly status: number | null,
    detail?: string,
    public readonly code?: string,
  ) {
    super(
      detail ??
        (status === 401 || status === 403
          ? "Your session cannot access this operation. Sign in again or check your access."
          : status === 400 || status === 422
            ? "The request was rejected. Check the entered values."
            : status === 409
              ? "The request conflicts with an existing record or previous request."
              : "The request could not be completed. Please try again."),
    );
    this.name = "DashboardApiError";
  }
}

export async function request(path: string, init?: RequestInit): Promise<Response> {
  let response: Response;
  try {
    response = await sessionFetch(path, {
      ...init,
      cache: "no-store",
      credentials: "same-origin",
      redirect: "error",
    });
  } catch {
    throw new DashboardApiError(null);
  }
  if (!response.ok) {
    let detail: string | undefined;
    let code: string | undefined;

    try {
      const body = (await response.json()) as { error?: { code?: unknown; message?: unknown } };

      // Only messages written for people are shown; others keep the generic text for the status.
      if (
        typeof body.error?.code === "string" &&
        [
          "secrets_not_configured",
          "secret_limit",
          "protection_unavailable",
          "protection_too_short",
          "github_not_configured",
          "github_unauthorized",
          "github_not_found",
          "github_rate_limited",
          "github_unavailable",
          "unsupported_provider",
          "issue_not_found",
          "job_not_deletable",
          "tokens_unavailable",
          "connections_unavailable",
          "connection_exists",
          "invalid_address",
          "sign_in_refused",
          "goal_state",
          "goals_unavailable",
          "repository_not_created",
          "sign_in_failed",
          "agents_unavailable",
          "projects_unavailable",
          "invalid_plan",
          "decisions_unavailable",
          "source_not_found",
          "releases_unavailable",
          "release_unsupported",
          "release_token_missing",
          "nothing_to_release",
          "release_failed",
          "release_conflict",
          "lead_unavailable",
          "lead_item_settled",
          "provider_disabled",
        ].includes(body.error.code) &&
        typeof body.error.message === "string"
      ) {
        detail = body.error.message;
        code = body.error.code;
      }
    } catch {
      // Keep the generic message.
    }

    throw new DashboardApiError(response.status, detail, code);
  }
  return response;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isJob(value: unknown): value is Job {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.repositoryId === "string" &&
    typeof value.title === "string" &&
    typeof value.description === "string" &&
    typeof value.provider === "string" &&
    ["claude", "codex", "copilot"].includes(value.provider) &&
    (value.workerId === null || typeof value.workerId === "string") &&
    Number.isSafeInteger(value.version) &&
    (value.version as number) >= 0 &&
    typeof value.state === "string" &&
    [
      "queued",
      "claimed",
      "working",
      "waiting",
      "verifying",
      "ready",
      "done",
      "failed",
      "stopped",
      "interrupted",
    ].includes(value.state) &&
    typeof value.createdAt === "string" &&
    !Number.isNaN(Date.parse(value.createdAt))
  );
}

function isRepository(value: unknown): value is Repository {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.provider === "string" &&
    ["github", "bitbucket"].includes(value.provider) &&
    typeof value.owner === "string" &&
    typeof value.name === "string" &&
    typeof value.defaultBranch === "string" &&
    typeof value.createdAt === "string" &&
    !Number.isNaN(Date.parse(value.createdAt)) &&
    (value.deliveryMode === undefined ||
      value.deliveryMode === null ||
      ["manual", "open_pr", "auto_merge"].includes(value.deliveryMode as string))
  );
}

export async function getModelDefaults(): Promise<{
  models: Partial<Record<"claude" | "codex" | "copilot", AgentModel[]>>;
  defaults: Record<string, ModelDefault>;
}> {
  const body = (await (await request("/api/v1/models")).json().catch(() => null)) as unknown;
  const lists = isRecord(body) && isRecord(body.models) ? body.models : {};

  return {
    models: Object.fromEntries(Object.entries(lists).filter(([, list]) => Array.isArray(list))),
    defaults: isRecord(body) && isRecord(body.defaults) ? (body.defaults as Record<string, ModelDefault>) : {},
  };
}

export async function saveModelDefault(provider: "claude" | "codex" | "copilot", value: ModelDefault): Promise<void> {
  await request("/api/v1/models", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ provider, ...value }),
  });
}

export type GitIdentity = { name: string; email: string };

export async function getGitIdentity(): Promise<GitIdentity | null> {
  const body = (await (await request("/api/v1/git-identity")).json().catch(() => null)) as unknown;
  const identity = isRecord(body) && isRecord(body.identity) ? body.identity : null;

  return identity && typeof identity.name === "string" && typeof identity.email === "string"
    ? { name: identity.name, email: identity.email }
    : null;
}

export async function saveGitIdentity(identity: GitIdentity): Promise<void> {
  await request("/api/v1/git-identity", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(identity),
  });
}

export async function clearGitIdentity(): Promise<void> {
  await request("/api/v1/git-identity", { method: "DELETE" });
}

export async function setRepositoryChecks(repository: Repository, checks: string[]): Promise<void> {
  await request(
    `/api/v1/repositories/${repository.provider}/${encodeURIComponent(repository.owner)}` +
      `/${encodeURIComponent(repository.name)}`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ defaultBranch: repository.defaultBranch, checks }),
    },
  );
}

function secretsPath(repository: Repository): string {
  return (
    `/api/v1/repositories/${repository.provider}/${encodeURIComponent(repository.owner)}` +
    `/${encodeURIComponent(repository.name)}/secrets`
  );
}

export type ChecklistState = "done" | "owner" | "factory" | "failed";
export type SetupChecklistItem = { item: string; state: ChecklistState; detail?: string };

function checklistPath(repository: Repository): string {
  return (
    `/api/v1/repositories/${repository.provider}/${encodeURIComponent(repository.owner)}` +
    `/${encodeURIComponent(repository.name)}/checklist`
  );
}

/** What an app repository still needs before production. The factory checks GitHub on each call. */
export async function getRepositoryChecklist(repository: Repository): Promise<SetupChecklistItem[]> {
  const response = await request(checklistPath(repository));
  const body = (await response.json().catch(() => null)) as unknown;

  if (!isRecord(body) || !Array.isArray(body.items)) {
    throw new DashboardApiError(response.status);
  }

  return body.items.flatMap((entry): SetupChecklistItem[] =>
    isRecord(entry) &&
    typeof entry.item === "string" &&
    (entry.state === "done" || entry.state === "owner" || entry.state === "factory" || entry.state === "failed")
      ? [
          {
            item: entry.item,
            state: entry.state,
            ...(typeof entry.detail === "string" ? { detail: entry.detail } : {}),
          },
        ]
      : [],
  );
}

export type RepositorySecretList = { names: string[]; protections: Record<string, Protection> };

// Every call answers with names and where kept values may go; values never come back.
async function secretList(response: Response): Promise<RepositorySecretList> {
  const body = (await response.json().catch(() => null)) as unknown;

  if (!isRecord(body) || !Array.isArray(body.names) || !body.names.every((name) => typeof name === "string")) {
    throw new DashboardApiError(response.status);
  }

  return {
    names: body.names as string[],
    protections: (isRecord(body.protections) ? body.protections : {}) as Record<string, Protection>,
  };
}

export async function listRepositorySecrets(repository: Repository): Promise<RepositorySecretList> {
  return secretList(await request(secretsPath(repository)));
}

/** `protection` left out keeps who holds it; null gives it to the agent. */
export async function setRepositorySecret(
  repository: Repository,
  name: string,
  value: string,
  protection?: Protection | null,
): Promise<RepositorySecretList> {
  return secretList(
    await request(secretsPath(repository), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name,
        value,
        ...(protection === undefined
          ? {}
          : { hosts: protection === null ? null : protection.hosts, inBody: protection?.inBody ?? false }),
      }),
    }),
  );
}

export async function removeRepositorySecret(repository: Repository, name: string): Promise<RepositorySecretList> {
  return secretList(await request(`${secretsPath(repository)}/${encodeURIComponent(name)}`, { method: "DELETE" }));
}

/** Whether the factory can keep a value itself: it needs sign-in and agents running as their own user. */
export async function protectionAllowed(): Promise<boolean> {
  const body = (await (await request("/api/v1/connections")).json()) as { allowed?: unknown };

  return body.allowed === true;
}

export async function setRepositoryDelivery(
  repository: Repository,
  mode: "inherit" | "manual" | "open_pr" | "auto_merge",
): Promise<void> {
  await request(
    `/api/v1/repositories/${repository.provider}/${encodeURIComponent(repository.owner)}` +
      `/${encodeURIComponent(repository.name)}`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ defaultBranch: repository.defaultBranch, deliveryMode: mode }),
    },
  );
}

async function list<T>(
  path: string,
  key: string,
  validate: (value: unknown) => value is T,
  cursor?: string,
  extra: Record<string, string> = {},
): Promise<Page<T>> {
  const query = new URLSearchParams({ limit: "100", ...extra });
  if (cursor) {
    query.set("cursor", cursor);
  }
  const response = await request(`${path}?${query}`);
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new DashboardApiError(null);
  }
  if (
    !isRecord(body) ||
    !Array.isArray(body[key]) ||
    !body[key].every(validate) ||
    !(body.nextCursor === null || (typeof body.nextCursor === "string" && body.nextCursor.length > 0)) ||
    body.nextCursor === cursor
  ) {
    throw new DashboardApiError(null);
  }
  return { items: body[key], nextCursor: body.nextCursor };
}

export function listJobs(cursor?: string, repositoryId?: string, archived = false): Promise<Page<Job>> {
  return list("/api/v1/jobs", "jobs", isJob, cursor, {
    ...(repositoryId ? { repositoryId } : {}),
    ...(archived ? { archived: "true" } : {}),
  });
}

async function postJson(path: string, body: object): Promise<void> {
  await request(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
}

export function setJobArchived(id: string, archived: boolean): Promise<void> {
  return postJson(`/api/v1/jobs/${encodeURIComponent(id)}/archive`, { archived });
}

export function setGoalArchived(id: string, archived: boolean): Promise<void> {
  return postJson(`/api/v1/goals/${encodeURIComponent(id)}/archive`, { archived });
}

export function fixJobConflicts(job: Pick<Job, "id" | "version">): Promise<void> {
  return postJson(`/api/v1/jobs/${encodeURIComponent(job.id)}/fix-conflicts`, { version: job.version });
}

export function archiveDoneJobs(repositoryId?: string): Promise<void> {
  return postJson("/api/v1/jobs/archive-done", repositoryId ? { repositoryId } : {});
}

export function listRepositories(cursor?: string): Promise<Page<Repository>> {
  return list("/api/v1/repositories", "repositories", isRepository, cursor);
}

function repositoryPath(repository: Pick<Repository, "provider" | "owner" | "name">): string {
  return (
    `/api/v1/repositories/${repository.provider}/${encodeURIComponent(repository.owner)}` +
    `/${encodeURIComponent(repository.name)}`
  );
}

export async function removeRepository(repository: Pick<Repository, "provider" | "owner" | "name">): Promise<void> {
  const response = await fetch(repositoryPath(repository), { method: "DELETE", credentials: "same-origin" });

  if (!response.ok) {
    // The server's reason matters here: it says how many jobs are still unfinished.
    const body = (await response.json().catch(() => null)) as { error?: { message?: string } } | null;
    throw new DashboardApiError(response.status, body?.error?.message);
  }
}

export async function setRepositoryEnabled(repository: Repository, enabled: boolean): Promise<void> {
  await request(repositoryPath(repository), {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ defaultBranch: repository.defaultBranch, enabled }),
  });
}

export async function setRepositoryAutoRelease(repository: Repository, autoRelease: boolean): Promise<void> {
  await request(repositoryPath(repository), {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ defaultBranch: repository.defaultBranch, autoRelease }),
  });
}

export type RepositoryIssue = {
  number: number;
  title: string;
  url: string;
  // The job made for this issue earlier, if any.
  jobId: string | null;
};

export async function listRepositoryIssues(
  repository: Repository,
): Promise<{ issues: RepositoryIssue[]; truncated: boolean }> {
  const response = await request(`${repositoryPath(repository)}/issues`);
  const body: unknown = await response.json().catch(() => null);

  if (
    !isRecord(body) ||
    !Array.isArray(body.issues) ||
    typeof body.truncated !== "boolean" ||
    !body.issues.every(
      (issue) =>
        isRecord(issue) &&
        Number.isSafeInteger(issue.number) &&
        typeof issue.title === "string" &&
        typeof issue.url === "string" &&
        (issue.jobId === null || typeof issue.jobId === "string"),
    )
  ) {
    throw new DashboardApiError(null);
  }

  return { issues: body.issues as RepositoryIssue[], truncated: body.truncated };
}

export async function importRepositoryIssues(
  repository: Repository,
  input: { issues: number[]; provider: NewJob["provider"]; changeType: ChangeType },
): Promise<{ imported: number; skipped: number }> {
  const total = { imported: 0, skipped: 0 };

  // The server takes 20 at a time.
  for (let start = 0; start < input.issues.length; start += 20) {
    const response = await request(`${repositoryPath(repository)}/issues/import`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...input, issues: input.issues.slice(start, start + 20) }),
    });
    const body: unknown = await response.json().catch(() => null);

    if (!isRecord(body) || !Array.isArray(body.imported) || !Array.isArray(body.skipped)) {
      throw new DashboardApiError(null);
    }

    total.imported += body.imported.length;
    total.skipped += body.skipped.length;
  }

  return total;
}

export async function releaseJob(id: string): Promise<void> {
  await request(`/api/v1/jobs/${encodeURIComponent(id)}/release`, { method: "POST" });
}

export async function deleteJob(id: string): Promise<void> {
  await request(`/api/v1/jobs/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export async function dropJobDependency(id: string, dependencyId: string): Promise<void> {
  await request(`/api/v1/jobs/${encodeURIComponent(id)}/dependencies/${encodeURIComponent(dependencyId)}`, {
    method: "DELETE",
  });
}

export async function createJob(job: NewJob, key: string): Promise<void> {
  await request("/api/v1/jobs", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Idempotency-Key": key },
    body: JSON.stringify(job),
  });
}

export async function registerRepository(repository: NewRepository): Promise<void> {
  const { provider, owner, name, defaultBranch, deliveryMode } = repository;
  if (
    !/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(owner) ||
    !/^[A-Za-z0-9._-]{1,100}$/.test(name) ||
    name === "." ||
    name === ".."
  ) {
    throw new DashboardApiError(400);
  }
  await request(
    `/api/v1/repositories/${encodeURIComponent(provider)}/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ defaultBranch, ...(deliveryMode ? { deliveryMode } : {}) }),
    },
  );
}

export type UsageTotals = {
  runs: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  costKnownRuns: number;
};
export type UsageSummary = {
  days: number;
  total: UsageTotals;
  // The part of the total that the lead agent used.
  lead: UsageTotals;
  byDay: Array<UsageTotals & { day: string }>;
};

export async function getUsage(days: 7 | 30 | 90, repositoryId?: string): Promise<UsageSummary> {
  const query = new URLSearchParams({ days: String(days) });

  if (repositoryId) {
    query.set("repositoryId", repositoryId);
  }

  const response = await request(`/api/v1/usage?${query}`);
  const body: unknown = await response.json().catch(() => null);
  const total = isRecord(body) && isRecord(body.total) ? body.total : null;

  if (
    !isRecord(body) ||
    !total ||
    ![
      body.days,
      total.runs,
      total.inputTokens,
      total.outputTokens,
      total.cacheReadTokens,
      total.cacheWriteTokens,
      total.costUsd,
      total.costKnownRuns,
    ].every((value) => typeof value === "number") ||
    !isRecord(body.lead) ||
    !Array.isArray(body.byDay)
  ) {
    throw new DashboardApiError(null);
  }

  return body as UsageSummary;
}

export type TokenName =
  | "claude_oauth"
  | "codex_api_key"
  | "copilot_token"
  | "github_account"
  | "github_read"
  | "github_publish"
  | "bitbucket_publish"
  | "slack_bot"
  | "slack_app"
  | "cloudflare"
  | "expo"
  | "resend"
  | "app_store_connect_key"
  | "app_store_connect_key_id"
  | "app_store_connect_issuer"
  | "app_review_contact";
export type TokenStatus = {
  name: TokenName;
  source: "environment" | "settings" | "sign-in" | null;
  hint: string | null;
  updatedAt: number | null;
};

function isTokenStatus(value: unknown): value is TokenStatus {
  return (
    isRecord(value) &&
    typeof value.name === "string" &&
    [
      "claude_oauth",
      "codex_api_key",
      "copilot_token",
      "github_account",
      "github_read",
      "github_publish",
      "bitbucket_publish",
      "slack_bot",
      "slack_app",
      "cloudflare",
      "expo",
      "resend",
      "app_store_connect_key",
      "app_store_connect_key_id",
      "app_store_connect_issuer",
      "app_review_contact",
    ].includes(value.name) &&
    (value.source === null || value.source === "settings" || value.source === "sign-in") &&
    (value.hint === null || typeof value.hint === "string") &&
    (value.updatedAt === null || Number.isSafeInteger(value.updatedAt))
  );
}

export async function listLimits(): Promise<import("../../storage/limits").ProviderLimits[]> {
  const body = (await (await request("/api/v1/limits")).json()) as { limits?: unknown };

  if (!Array.isArray(body.limits)) {
    throw new DashboardApiError(null, "The server sent limits in an unexpected shape.");
  }

  return body.limits as import("../../storage/limits").ProviderLimits[];
}

export type AgentConnection = {
  provider: "claude" | "codex" | "copilot";
  canSignIn: boolean;
  installed: boolean;
  ready: boolean;
  method: "token" | "sign-in" | null;
  pending: { url: string; code: string; expiresAt: number } | null;
  error: string | null;
};

export async function listAgents(): Promise<AgentConnection[]> {
  const body = (await (await request("/api/v1/agents")).json()) as { agents?: unknown };

  if (!Array.isArray(body.agents)) {
    throw new DashboardApiError(null, "The server sent agents in an unexpected shape.");
  }

  return body.agents as AgentConnection[];
}

export async function signInAgent(provider: AgentConnection["provider"]): Promise<void> {
  await request(`/api/v1/agents/${provider}/sign-in`, { method: "POST" });
}

export async function cancelAgentSignIn(provider: AgentConnection["provider"]): Promise<void> {
  await request(`/api/v1/agents/${provider}/sign-in`, { method: "DELETE" });
}

export async function signOutAgent(provider: AgentConnection["provider"]): Promise<void> {
  await request(`/api/v1/agents/${provider}/sign-out`, { method: "POST" });
}

export async function listTokens(): Promise<TokenStatus[]> {
  const body = (await (await request("/api/v1/settings/tokens")).json()) as { tokens?: unknown };

  if (!Array.isArray(body.tokens) || !body.tokens.every(isTokenStatus)) {
    throw new DashboardApiError(null, "The server sent tokens in an unexpected shape.");
  }

  return body.tokens;
}

export async function saveToken(name: TokenName, value: string): Promise<void> {
  await request(`/api/v1/settings/tokens/${name}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ value }),
  });
}

export async function removeToken(name: TokenName): Promise<void> {
  await request(`/api/v1/settings/tokens/${name}`, { method: "DELETE" });
}

type ReviewReason = {
  kind: string;
  tone: "attention" | "info";
  title: string;
  detail: string | null;
  redeliver?: boolean;
};

export type JobReview = {
  generation: number;
  reasons: ReviewReason[];
  feedback: { generation: number; text: string; createdAt: number }[];
  // Approving the job would have its pull request merged.
  mergeable?: boolean;
  // The factory is already waiting to merge it.
  merging?: boolean;
};

function isReviewReason(value: unknown): value is ReviewReason {
  return (
    isRecord(value) &&
    typeof value.kind === "string" &&
    (value.tone === "attention" || value.tone === "info") &&
    typeof value.title === "string" &&
    (value.detail === null || typeof value.detail === "string")
  );
}

export async function getJobReview(id: string): Promise<JobReview> {
  const response = await request(`/api/v1/jobs/${encodeURIComponent(id)}/review`);
  const body = (await response.json().catch(() => null)) as unknown;
  const review = isRecord(body) ? body.review : null;

  if (
    !isRecord(review) ||
    typeof review.generation !== "number" ||
    !Array.isArray(review.reasons) ||
    !review.reasons.every(isReviewReason) ||
    !Array.isArray(review.feedback)
  ) {
    throw new DashboardApiError(null, "The review details could not be read.");
  }

  return review as JobReview;
}

export async function sendBackJob(
  job: Pick<Job, "id" | "version">,
  feedback: string,
  options: { startOver?: boolean } = {},
): Promise<void> {
  await request(`/api/v1/jobs/${encodeURIComponent(job.id)}/rework`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ version: job.version, feedback, ...(options.startOver ? { startOver: true } : {}) }),
  });
}

/** Approves the work: its pull request is merged once the checks pass. */
export async function approveJob(job: Pick<Job, "id" | "version">): Promise<void> {
  await request(`/api/v1/jobs/${encodeURIComponent(job.id)}/approve`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ version: job.version }),
  });
}

/** Sends the saved commits of a failed delivery again. No agent runs. */
export async function redeliverJob(job: Pick<Job, "id" | "version">): Promise<void> {
  await request(`/api/v1/jobs/${encodeURIComponent(job.id)}/redeliver`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ version: job.version }),
  });
}

export type AuditEntry = {
  id: string;
  at: number;
  actor: "you" | "worker" | "factory";
  action: string;
  summary: string;
  jobId: string | null;
  repositoryId: string | null;
};

function isAuditEntry(value: unknown): value is AuditEntry {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.at === "number" &&
    (value.actor === "you" || value.actor === "worker" || value.actor === "factory") &&
    typeof value.action === "string" &&
    typeof value.summary === "string" &&
    (value.jobId === null || typeof value.jobId === "string") &&
    (value.repositoryId === null || typeof value.repositoryId === "string")
  );
}

export async function listAudit(options: {
  offset: number;
  limit: number;
  repositoryId?: string;
  type?: AuditType;
  actor?: AuditEntry["actor"];
}): Promise<{ entries: AuditEntry[]; total: number }> {
  const query = new URLSearchParams({ limit: String(options.limit), offset: String(options.offset) });

  for (const name of ["repositoryId", "type", "actor"] as const) {
    const value = options[name];

    if (value) {
      query.set(name, value);
    }
  }

  const response = await request(`/api/v1/audit?${query}`);
  const body = (await response.json().catch(() => null)) as unknown;

  if (
    !isRecord(body) ||
    !Array.isArray(body.entries) ||
    !body.entries.every(isAuditEntry) ||
    typeof body.total !== "number"
  ) {
    throw new DashboardApiError(null, "The audit timeline could not be read.");
  }

  return { entries: body.entries, total: body.total };
}

export type PlaybookDocument = {
  id: string;
  title: string;
  appliesTo: string;
  content: string;
  source: string | null;
};

export async function listPlaybooks(): Promise<PlaybookDocument[]> {
  const response = await request("/api/v1/playbooks");
  const body = (await response.json().catch(() => null)) as unknown;
  const playbooks = isRecord(body) ? body.playbooks : null;

  if (
    !Array.isArray(playbooks) ||
    !playbooks.every(
      (entry) =>
        isRecord(entry) &&
        typeof entry.id === "string" &&
        typeof entry.title === "string" &&
        typeof entry.appliesTo === "string" &&
        typeof entry.content === "string" &&
        (entry.source === null || typeof entry.source === "string"),
    )
  ) {
    throw new DashboardApiError(null, "The playbooks could not be read.");
  }

  return playbooks as PlaybookDocument[];
}

export async function setRepositoryPlaybook(repository: Repository, playbook: string): Promise<void> {
  await request(
    `/api/v1/repositories/${repository.provider}/${encodeURIComponent(repository.owner)}` +
      `/${encodeURIComponent(repository.name)}`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ defaultBranch: repository.defaultBranch, playbook }),
    },
  );
}

export type GoalSummary = import("../../storage/goals").GoalSummary;
type GoalMessage = import("../../storage/goals").GoalMessage;
export type GoalPlan = import("../../goals/plan").GoalPlan;
export type PlannedJob = GoalPlan["jobs"][number];
type StoredGoalPlan = { id: number; jobId: string; generation: number; plan: GoalPlan; createdAt: number };
export type GoalJob = import("../../storage/goals").GoalJob;
export type GoalDetail = {
  goal: GoalSummary;
  plan: StoredGoalPlan | null;
  messages: GoalMessage[];
  jobs?: GoalJob[];
  issues?: import("../../storage/goals").GoalIssueSummary[];
  // The phases of a goal that was split, in order.
  children?: {
    id: string;
    title: string;
    phase?: number;
    progress: GoalSummary["progress"];
    jobs: { total: number; done: number };
    withLead?: true;
  }[];
};

function isGoalSummary(value: unknown): value is GoalSummary {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.repositoryId === "string" &&
    typeof value.title === "string" &&
    typeof value.progress === "string" &&
    isRecord(value.jobs)
  );
}

function isGoalDetail(value: unknown): value is GoalDetail {
  return (
    isRecord(value) &&
    isGoalSummary(value.goal) &&
    (value.plan === null || isRecord(value.plan)) &&
    Array.isArray(value.messages)
  );
}

export function readGoalDetail(value: unknown): GoalDetail | null {
  return isGoalDetail(value) ? value : null;
}

export async function listGoals(repositoryId?: string, archived = false): Promise<GoalSummary[]> {
  const search = new URLSearchParams({
    ...(repositoryId ? { repositoryId } : {}),
    ...(archived ? { archived: "true" } : {}),
  }).toString();
  const query = search ? `?${search}` : "";
  const response = await request(`/api/v1/goals${query}`);
  const body = (await response.json().catch(() => null)) as unknown;
  const goals = isRecord(body) ? body.goals : null;

  if (!Array.isArray(goals) || !goals.every(isGoalSummary)) {
    throw new DashboardApiError(null, "The goals could not be read.");
  }

  return goals;
}

export async function getGoal(id: string): Promise<GoalDetail> {
  const response = await request(`/api/v1/goals/${encodeURIComponent(id)}`);
  const body = (await response.json().catch(() => null)) as unknown;

  if (!isGoalDetail(body)) {
    throw new DashboardApiError(null, "The goal could not be read.");
  }

  return body;
}

export async function createGoal(
  goal: ({ repositoryId: string } | { newProject: true }) & {
    title: string;
    description: string;
    provider: "claude" | "codex" | "copilot";
    model?: string;
    effort?: string;
    // A different agent to plan with; left out, the agent above plans too.
    planner?: { provider: "claude" | "codex" | "copilot"; model?: string; effort?: string };
    // Open GitHub issues for the planner to refine into jobs.
    issues?: number[];
    // The planner writes a product brief and the goals that build it, instead of a list of jobs.
    product?: true;
  },
): Promise<GoalSummary> {
  const response = await request("/api/v1/goals", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(goal),
  });
  const body = (await response.json().catch(() => null)) as unknown;

  if (!isRecord(body) || !isGoalSummary(body.goal)) {
    throw new DashboardApiError(null, "The goal was saved but could not be read back. Reload the page.");
  }

  return body.goal;
}

export async function sendGoalMessage(id: string, text: string): Promise<void> {
  await request(`/api/v1/goals/${encodeURIComponent(id)}/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text }),
  });
}

export async function approveGoal(id: string, plan: GoalPlan, held: boolean): Promise<string[]> {
  return (await approveGoalPlan(id, plan, held)).jobIds;
}

/** Approves a plan: the jobs it made, or, for a plan split into phases, the goals made from its phases. */
export async function approveGoalPlan(
  id: string,
  plan: GoalPlan,
  held: boolean,
): Promise<{ jobIds: string[]; goalIds: string[] }> {
  const response = await request(`/api/v1/goals/${encodeURIComponent(id)}/approve`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ plan, held }),
  });
  const body = (await response.json().catch(() => null)) as unknown;
  const strings = (value: unknown) =>
    Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

  return {
    jobIds: strings(isRecord(body) ? body.jobIds : null),
    goalIds: strings(isRecord(body) ? body.goalIds : null),
  };
}

export async function startGoalPhase(id: string): Promise<void> {
  await request(`/api/v1/goals/${encodeURIComponent(id)}/start`, { method: "POST" });
}

export async function writeGoalPlan(id: string): Promise<void> {
  await request(`/api/v1/goals/${encodeURIComponent(id)}/write-plan`, { method: "POST" });
}

export async function cancelGoal(id: string): Promise<void> {
  await request(`/api/v1/goals/${encodeURIComponent(id)}/cancel`, { method: "POST" });
}

export type ReferenceEntry = import("../../storage/decisions").Decision;

function isReferenceEntry(value: unknown): value is ReferenceEntry {
  return (
    isRecord(value) &&
    typeof value.id === "number" &&
    typeof value.repositoryId === "string" &&
    (value.kind === "decision" || value.kind === "note") &&
    (value.author === "agent" || value.author === "you") &&
    typeof value.title === "string" &&
    typeof value.decision === "string" &&
    typeof value.createdAt === "number"
  );
}

export async function listReference(
  options: { repositoryId?: string; archived?: boolean } = {},
): Promise<ReferenceEntry[]> {
  const search = new URLSearchParams();

  if (options.repositoryId) {
    search.set("repositoryId", options.repositoryId);
  }

  if (options.archived) {
    search.set("archived", "true");
  }

  const response = await request(`/api/v1/decisions${search.size ? `?${search}` : ""}`);
  const body = (await response.json().catch(() => null)) as unknown;
  const entries = isRecord(body) ? body.decisions : null;

  if (!Array.isArray(entries) || !entries.every(isReferenceEntry)) {
    throw new DashboardApiError(null, "The Reference page could not be read.");
  }

  return entries;
}

export async function addReference(entry: {
  repositoryId: string;
  kind: "decision" | "note";
  title: string;
  context?: string;
  decision: string;
  consequences?: string;
}): Promise<void> {
  await request("/api/v1/decisions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(entry),
  });
}

export async function setReferenceArchived(id: number, archived: boolean): Promise<void> {
  await request(`/api/v1/decisions/${id}/archive`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ archived }),
  });
}

export type SourceView = import("../../source/browse").SourceView;

export async function getSource(repositoryId: string, branch?: string, path?: string): Promise<SourceView> {
  const search = new URLSearchParams();

  if (branch) {
    search.set("branch", branch);
  }

  if (path) {
    search.set("path", path);
  }

  const response = await request(
    `/api/v1/source/${encodeURIComponent(repositoryId)}${search.size ? `?${search}` : ""}`,
  );
  const body = (await response.json().catch(() => null)) as unknown;

  if (!isRecord(body) || typeof body.available !== "boolean") {
    throw new DashboardApiError(null, "The source could not be read.");
  }

  return body as SourceView;
}

type ReleaseCandidate = import("../../storage/releases").ReleaseCandidate;
export type Release = import("../../storage/releases").Release;
export type ReleaseOverview = {
  candidates: ReleaseCandidate[];
  history: Release[];
  next: { version: string; bump: "major" | "minor" | "patch"; notes: string } | null;
  canPublish: boolean;
};

export async function getReleases(repositoryId: string): Promise<ReleaseOverview> {
  const response = await request(`/api/v1/releases/${encodeURIComponent(repositoryId)}`);
  const body = (await response.json().catch(() => null)) as unknown;

  if (!isRecord(body) || !Array.isArray(body.candidates) || !Array.isArray(body.history)) {
    throw new DashboardApiError(null, "The releases could not be read.");
  }

  return body as ReleaseOverview;
}

export async function publishRelease(repositoryId: string, major: boolean): Promise<Release> {
  const response = await request(`/api/v1/releases/${encodeURIComponent(repositoryId)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(major ? { major: true } : {}),
  });
  const body = (await response.json().catch(() => null)) as unknown;

  if (!isRecord(body) || !isRecord(body.release)) {
    throw new DashboardApiError(null, "The release was published but could not be read back. Reload the page.");
  }

  return body.release as Release;
}

export async function setAgent(
  kind: "jobs" | "goals",
  id: string,
  choice: { provider: string; model?: string; effort?: string },
): Promise<void> {
  await request(`/api/v1/${kind}/${encodeURIComponent(id)}/agent`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(choice),
  });
}

/** Choose the agent that plans a draft goal, or (null) have the goal's own agent plan. */
export async function setGoalPlanner(
  id: string,
  choice: { provider: string; model?: string; effort?: string } | null,
): Promise<void> {
  await request(
    `/api/v1/goals/${encodeURIComponent(id)}/planner`,
    choice
      ? { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(choice) }
      : { method: "DELETE" },
  );
}

export type StorageSize = { bytes: number; freeBytes: number };

export async function getStorage(): Promise<StorageSize> {
  const response = await request("/api/v1/storage");
  const body: unknown = await response.json().catch(() => null);

  if (!isRecord(body) || typeof body.bytes !== "number" || typeof body.freeBytes !== "number") {
    throw new DashboardApiError(null, "The storage size could not be read.");
  }

  return { bytes: body.bytes, freeBytes: body.freeBytes };
}

export type RepositoryConnection = { id: string; name: string; tools: ToolInfo[]; allowed: string[] };

export async function listConnections(): Promise<Connection[]> {
  const body = (await (await request("/api/v1/connections")).json()) as { connections?: unknown };

  if (!Array.isArray(body.connections)) {
    throw new DashboardApiError(null, "The server sent connections in an unexpected shape.");
  }

  return body.connections as Connection[];
}

/** Why the server's tools could not be read, if they could not: the connection is saved either way. */
async function warningFrom(response: Response): Promise<string | undefined> {
  const body = (await response.json().catch(() => null)) as unknown;

  return isRecord(body) && typeof body.warning === "string" ? body.warning : undefined;
}

export async function addConnection(input: z.input<typeof connectionInput>): Promise<string | undefined> {
  return warningFrom(
    await request("/api/v1/connections", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    }),
  );
}

export async function refreshConnectionTools(id: string): Promise<string | undefined> {
  return warningFrom(await request(`/api/v1/connections/${encodeURIComponent(id)}/tools`, { method: "POST" }));
}

export async function setConnectionChanges(id: string, allowChanges: boolean): Promise<string | undefined> {
  return warningFrom(
    await request(`/api/v1/connections/${encodeURIComponent(id)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ allowChanges }),
    }),
  );
}

export type SignInStart = { url: string; at: string; server: string };

/** Where to send the person to sign a connection in. Nothing has happened yet when this answers. */
export async function startConnectionSignIn(id: string): Promise<SignInStart> {
  const response = await request(`/api/v1/connections/${encodeURIComponent(id)}/sign-in`, { method: "POST" });
  const body = (await response.json().catch(() => null)) as unknown;

  if (!isRecord(body) || typeof body.url !== "string" || !body.url.startsWith("https://")) {
    throw new DashboardApiError(response.status);
  }

  return body as SignInStart;
}

export async function removeConnection(id: string): Promise<void> {
  await request(`/api/v1/connections/${encodeURIComponent(id)}`, { method: "DELETE" });
}

function connectionsPath(repository: Repository): string {
  return (
    `/api/v1/repositories/${repository.provider}/${encodeURIComponent(repository.owner)}` +
    `/${encodeURIComponent(repository.name)}/connections`
  );
}

async function switches(response: Response): Promise<RepositoryConnection[]> {
  const body = (await response.json().catch(() => null)) as unknown;

  if (!isRecord(body) || !Array.isArray(body.connections)) {
    throw new DashboardApiError(response.status);
  }

  return body.connections as RepositoryConnection[];
}

export async function getRepositoryConnections(repository: Repository): Promise<RepositoryConnection[]> {
  return switches(await request(connectionsPath(repository)));
}

export async function setRepositoryConnections(
  repository: Repository,
  choices: { connectionId: string; tools: string[] }[],
): Promise<RepositoryConnection[]> {
  return switches(
    await request(connectionsPath(repository), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ choices }),
    }),
  );
}

/** Every app, where it lives and what the factory knows about it. The factory asks each address as it answers. */
export type AppsData = { apps: AppOverview[]; cloudflare: CloudflareFacts };

export async function listApps(): Promise<AppsData> {
  const response = await request("/api/v1/apps");
  const body = (await response.json().catch(() => null)) as unknown;

  if (!isRecord(body) || !Array.isArray(body.apps) || !isRecord(body.cloudflare)) {
    throw new DashboardApiError(response.status);
  }

  return body as AppsData;
}
