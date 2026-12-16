import type { LeadNote, LeadSettings, WaitingItem } from "../../storage/lead";
import { DashboardApiError, request } from "../dashboard/api";

export type { LeadNote, LeadSettings, WaitingItem };
export type LeadOverview = { settings: LeadSettings; runsLeftToday: number; items: WaitingItem[] };
export type LeadAgentChoice = { provider: string; model?: string; effort?: string };

const path = "/api/v1/lead";
const json = (method: string, body: object): RequestInit => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

async function overview(response: Response): Promise<LeadOverview> {
  const body = (await response.json().catch(() => null)) as LeadOverview | null;

  if (!body || !Array.isArray(body.items) || typeof body.settings?.paused !== "boolean") {
    throw new DashboardApiError(null);
  }

  return body;
}

export async function getLead(): Promise<LeadOverview> {
  return overview(await request(path));
}

export async function setLead(settings: Partial<LeadSettings>): Promise<LeadOverview> {
  return overview(await request(path, json("PUT", settings)));
}

export async function allowItem(id: string): Promise<LeadOverview> {
  return overview(await request(`${path}/items/${encodeURIComponent(id)}/allow`, { method: "POST" }));
}

export async function replyToItem(id: string, text: string): Promise<LeadOverview> {
  return overview(await request(`${path}/items/${encodeURIComponent(id)}/reply`, json("POST", { text })));
}

export async function handOverGoal(goalId: string): Promise<void> {
  await request(`/api/v1/goals/${encodeURIComponent(goalId)}/hand-over`, { method: "POST" });
}

export async function getDecisions(subject: { jobId: string } | { goalId: string }): Promise<LeadNote[]> {
  const body = (await (await request(`${path}/decisions?${new URLSearchParams(subject)}`)).json()) as {
    decisions?: LeadNote[];
  };

  return body.decisions ?? [];
}

export async function setRepositoryLead(
  repository: { provider: string; owner: string; name: string; defaultBranch: string },
  // Leaving `agent` out keeps the one chosen before; null is the one a new job gets.
  lead: { enabled: boolean; agent?: LeadAgentChoice | null },
): Promise<void> {
  await request(
    `/api/v1/repositories/${repository.provider}/${encodeURIComponent(repository.owner)}` +
      `/${encodeURIComponent(repository.name)}`,
    json("PUT", { defaultBranch: repository.defaultBranch, lead }),
  );
}
