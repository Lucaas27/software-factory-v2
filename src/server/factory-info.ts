/** What GET /api/v1/info answers: the commit each part of the factory runs. */
export type FactoryInfo = {
  dashboard: { commit: string; startedAt: string };
  worker: { commit: string; seenAt: string } | null;
};

export function factoryInfo(input: {
  commit: string;
  startedAt: string;
  worker: { commit: string; seenAt: string } | null;
}): FactoryInfo {
  return { dashboard: { commit: input.commit, startedAt: input.startedAt }, worker: input.worker };
}

const short = (commit: string) => (commit === "unknown" ? "an unknown commit" : commit.slice(0, 7));

/** The same answer as one line, for Slack's status. */
export function infoLine(info: FactoryInfo): string {
  const dashboard = short(info.dashboard.commit);

  if (!info.worker) {
    return `The dashboard runs ${dashboard}. The worker has not said what it runs yet.`;
  }

  if (info.worker.commit === info.dashboard.commit) {
    return `The factory runs ${dashboard}.`;
  }

  return `The dashboard runs ${dashboard} and the worker ${short(info.worker.commit)}.`;
}
