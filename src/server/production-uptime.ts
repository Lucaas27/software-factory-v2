import { type SlackText, uptimeDownMessage, uptimeUpMessage } from "../slack/messages.ts";
import type { AppProductionStore } from "../storage/app-production.ts";
import type { ProductionWatchStore, UptimeTarget } from "../storage/production-watch.ts";
import { cause } from "./release-watch.ts";

// Checks each app's production addresses every minute from the factory itself. Two failures in a row mean down. The
// message is posted first and recorded after, so a post Slack refuses is tried again next minute; "back" is only said
// when "down" was.

const timeoutMs = 10_000;

type Repository = { id: string; owner: string; name: string };

export type UptimeDeps = {
  production: Pick<AppProductionStore, "watchable">;
  watch: Pick<ProductionWatchStore, "recordCheck" | "announceDown" | "announceUp">;
  repositories: { list(): Repository[] };
  fetcher: typeof fetch;
  now: () => number;
  /** Tells the owner. Throws when Slack does not take it. */
  announce: (repository: Repository, text: SlackText) => Promise<void>;
};

type Result = { ok: true } | { ok: false; reason: string };

/** One address: the API must say `{"ok":true}`, the web app must answer 200. A redirect is a failure. */
async function check(fetcher: typeof fetch, target: UptimeTarget, base: string): Promise<Result> {
  const url = target === "api" ? `${base.replace(/\/+$/, "")}/health` : `${base.replace(/\/+$/, "")}/`;

  try {
    const response = await fetcher(url, { redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });

    if (response.status !== 200) {
      return { ok: false, reason: `status ${response.status}` };
    }

    if (target === "web") {
      return { ok: true };
    }

    const body: unknown = await response.json().catch(() => null);

    return typeof body === "object" && body !== null && (body as { ok?: unknown }).ok === true
      ? { ok: true }
      : { ok: false, reason: "status 200" };
  } catch (error) {
    // A timeout is told apart from a refused connection; the address itself is never put in the reason.
    return {
      ok: false,
      reason: error instanceof Error && error.name === "TimeoutError" ? "timed out" : "could not connect",
    };
  }
}

export async function checkUptime(deps: UptimeDeps): Promise<void> {
  const repositories = new Map(deps.repositories.list().map((repository) => [repository.id, repository]));

  // Each app and target has its own try: one failing must not hold up the others.
  for (const app of deps.production.watchable()) {
    const repository = repositories.get(app.repositoryId);

    if (!repository) {
      continue;
    }

    const targets: [UptimeTarget, string][] = [["api", app.apiUrl]];

    if (app.webUrl) {
      targets.push(["web", app.webUrl]);
    }

    for (const [target, base] of targets) {
      try {
        const result = await check(deps.fetcher, target, base);
        const at = deps.now();
        const seen = deps.watch.recordCheck(repository.id, target, result.ok, at);

        if (seen.wentDown && !result.ok) {
          await deps.announce(repository, uptimeDownMessage(repository.name, target, result.reason));
          deps.watch.announceDown(repository.id, target, at);
        } else if (seen.cameUp) {
          await deps.announce(repository, uptimeUpMessage(repository.name, target, (seen.downFor ?? 0) / 60_000));
          deps.watch.announceUp(repository.id, target);
        }
      } catch (error) {
        console.error(`[uptime] could not check ${repository.owner}/${repository.name} ${target}: ${cause(error)}`);
      }
    }
  }
}
