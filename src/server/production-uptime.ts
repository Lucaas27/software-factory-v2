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

// The most of an answer that is read. A health answer is a few bytes; anything longer is not one.
const bodyMax = 4_096;

/**
 * Only public host names are checked: a marker must not make the factory probe its own network. Not `localhost`, not
 * an IPv4 or IPv6 address, and not a name without a dot.
 */
export function watchableHost(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/\.$/, "");

    return (
      host.includes(".") &&
      host !== "localhost" &&
      !host.endsWith(".localhost") &&
      !host.includes(":") &&
      !/^[0-9.]+$/.test(host) &&
      !/^0x[0-9a-f]+$/i.test(host)
    );
  } catch {
    return false;
  }
}

/** Reads at most `bodyMax` bytes. Returns null when the answer is longer, and stops reading it. */
async function readSmall(response: Response): Promise<string | null> {
  const reader = response.body?.getReader();

  if (!reader) {
    return "";
  }

  const chunks: Uint8Array[] = [];
  let size = 0;

  for (;;) {
    const { done, value } = await reader.read();

    if (done) {
      break;
    }

    size += value.byteLength;

    if (size > bodyMax) {
      await reader.cancel().catch(() => undefined);

      return null;
    }

    chunks.push(value);
  }

  return Buffer.concat(chunks).toString("utf8");
}

/** One address: the API must say `{"ok":true}`, the web app must answer 200. A redirect is a failure. */
async function check(fetcher: typeof fetch, target: UptimeTarget, base: string): Promise<Result> {
  const url = target === "api" ? `${base.replace(/\/+$/, "")}/health` : `${base.replace(/\/+$/, "")}/`;

  try {
    const response = await fetcher(url, { redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });

    if (response.status !== 200 || target === "web") {
      // The body is not wanted; dropping it stops a long one from being pulled in.
      await response.body?.cancel().catch(() => undefined);

      return response.status === 200 ? { ok: true } : { ok: false, reason: `status ${response.status}` };
    }

    const text = await readSmall(response);
    let body: unknown = null;

    try {
      body = text === null ? null : JSON.parse(text);
    } catch {
      body = null;
    }

    return typeof body === "object" && body !== null && (body as { ok?: unknown }).ok === true
      ? { ok: true }
      : { ok: false, reason: "status 200" };
  } catch (error) {
    // A timeout (also during the body) is told apart from a refused connection; the address is never in the reason.
    return {
      ok: false,
      reason: error instanceof Error && error.name === "TimeoutError" ? "timed out" : "could not connect",
    };
  }
}

export async function checkUptime(deps: UptimeDeps): Promise<void> {
  const repositories = new Map(deps.repositories.list().map((repository) => [repository.id, repository]));

  const checks: { repository: Repository; target: UptimeTarget; base: string }[] = [];

  for (const app of deps.production.watchable()) {
    const repository = repositories.get(app.repositoryId);

    if (!repository) {
      continue;
    }

    for (const [target, base] of [
      ["api", app.apiUrl],
      ["web", app.webUrl],
    ] as const) {
      if (base && watchableHost(base)) {
        checks.push({ repository, target, base });
      }
    }
  }

  // The fetches go out together, so slow answers do not add up; check never throws.
  const results = await Promise.all(checks.map((one) => check(deps.fetcher, one.target, one.base)));

  // State and posts stay one after the other. Each has its own try: one failing must not hold up the others.
  for (const [index, one] of checks.entries()) {
    const result = results[index] as Result;
    const { repository, target } = one;

    try {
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
