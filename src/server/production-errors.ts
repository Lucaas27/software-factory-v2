import { CloudflareReadError, type ErrorCount, telemetryLimit } from "../releases/cloudflare-read.ts";
import { neverSent, SlackApiError } from "../slack/client.ts";
import { newErrorsMessage, type SlackText } from "../slack/messages.ts";
import type { AppProductionStore } from "../storage/app-production.ts";
import type { ErrorKind, ProductionWatchStore } from "../storage/production-watch.ts";
import { slugOf } from "./app-template.ts";
import { cause } from "./release-watch.ts";

// Every 15 minutes, reads each production app's Workers Logs and tells Slack the kinds of error it has not seen before.
// Staging kinds are only recorded: a new one keeps a release proposal waiting. The cursor, the kinds and what was told
// are in the database, so a restart loses nothing; only waits after a Cloudflare refusal are in memory.

const checkEveryMs = 15 * 60_000;
// Cloudflare takes a little while to make a log line readable, so the newest minutes are left for the next check.
const lagMs = 2 * 60_000;
const firstLookBackMs = 24 * 60 * 60_000;
// A refusal without its own wait (a revoked token, a 5xx) is not asked again for this long.
const refusedPauseMs = 5 * 60_000;
const sameCauseLogEveryMs = 60 * 60_000;
const kindsShown = 5;
const fingerprintMax = 200;

type Repository = { id: string; owner: string; name: string };

/** What survives only until a restart: how long to wait after Cloudflare said no, and when a cause was last logged. */
export type ErrorsMemory = {
  pausedUntil: number;
  account: string | undefined;
  logged: Map<string, number>;
  retryAt: Map<string, number>;
};

export function errorsMemory(): ErrorsMemory {
  return { pausedUntil: 0, account: undefined, logged: new Map(), retryAt: new Map() };
}

export type ErrorsDeps = {
  production: Pick<AppProductionStore, "watchable" | "production">;
  watch: Pick<ProductionWatchStore, "recordKinds" | "unannounced" | "markAnnounced" | "cursor" | "setCursor">;
  repositories: { list(): Repository[] };
  read: {
    account(): Promise<string>;
    errors(account: string, query: { scripts: string[]; from: number; to: number }): Promise<ErrorCount[]>;
  };
  memory: ErrorsMemory;
  now: () => number;
  /** Tells the owner. Throws when Slack does not take it. */
  announce: (repository: Repository, text: SlackText) => Promise<void>;
};

/**
 * The kind of an error: the Worker and the message with ids and numbers taken out, so "user 12 not found" and
 * "user 40 not found" are one kind. UUIDs go first, then runs of 8 or more hex characters, then digits.
 */
export function fingerprint(script: string, message: string): string {
  return `${script}:${message}`
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "#")
    .replace(/[0-9a-f]{8,}/gi, "#")
    .replace(/\d+/g, "#")
    .slice(0, fingerprintMax);
}

// The Worker names the setup gives an app, by the template's own rule (names.mjs): the stage always survives.
export function workerName(slug: string, stage: string): string {
  const room = 63 - stage.length - 1;

  return `${slug.slice(0, Math.max(room, 0)).replace(/-+$/, "") || "app"}-${stage}`.slice(0, 63).replace(/-+$/, "");
}

/** What the phone's report line says, or the message as it is. A phone report is a JSON line the API's /errors wrote. */
function unwrap(message: string): string {
  if (message.startsWith("{")) {
    try {
      const body: unknown = JSON.parse(message);

      if (typeof body === "object" && body !== null && (body as { kind?: unknown }).kind === "phone-error") {
        const text = (body as { message?: unknown }).message;

        return `Phone: ${typeof text === "string" ? text : "(no message)"}`;
      }
    } catch {
      // Not JSON: it is an ordinary message.
    }
  }

  return message;
}

function logOnce(memory: ErrorsMemory, at: number, text: string): void {
  const last = memory.logged.get(text);

  if (last !== undefined && at - last < sameCauseLogEveryMs) {
    return;
  }

  memory.logged.set(text, at);
  console.error(text);
}

export async function checkErrors(deps: ErrorsDeps): Promise<void> {
  const now = deps.now();
  const { memory } = deps;

  if (now < memory.pausedUntil) {
    return;
  }

  const repositories = new Map(deps.repositories.list().map((repository) => [repository.id, repository]));

  for (const app of deps.production.watchable()) {
    const repository = repositories.get(app.repositoryId);

    if (!repository) {
      continue;
    }

    try {
      await checkApp(deps, repository, now);
    } catch (error) {
      if (error instanceof CloudflareReadError) {
        // Everything waits: the token or Cloudflare is the cause, and the next app would meet the same answer.
        memory.account = undefined;
        memory.pausedUntil = now + (error.retryAfter !== undefined ? error.retryAfter * 1000 : refusedPauseMs);
        logOnce(memory, now, `[errors] Workers Logs could not be read: ${cause(error)}`);

        return;
      }

      logOnce(memory, now, `[errors] could not check ${repository.owner}/${repository.name}: ${cause(error)}`);
    }
  }
}

async function checkApp(deps: ErrorsDeps, repository: Repository, now: number): Promise<void> {
  const { watch, memory } = deps;
  const to = now - lagMs;
  const stored = watch.cursor(repository.id, "production");
  const retryAt = memory.retryAt.get(repository.id);

  if ((stored !== null && to - stored < checkEveryMs) || (retryAt !== undefined && now < retryAt)) {
    return;
  }

  const setup = Date.parse(deps.production.production(repository.id).setupStartedAt ?? "");
  // Every run is held to 24 hours back, so a long outage cannot leave a window Cloudflare refuses for good.
  const from = Math.max(stored ?? (Number.isNaN(setup) ? 0 : setup), to - firstLookBackMs);

  if (from >= to) {
    return;
  }

  const slug = slugOf(repository.name);
  const stages = {
    production: [workerName(slug, "api-production"), workerName(slug, "web-production")],
    staging: [workerName(slug, "api-staging"), workerName(slug, "web-staging")],
  };

  memory.account ??= await deps.read.account();

  const found = await deps.read.errors(memory.account, {
    scripts: [...stages.production, ...stages.staging],
    from,
    to,
  });
  const counts = { production: new Map<string, ErrorKind>(), staging: new Map<string, ErrorKind>() };
  // The real Worker of each kind seen in this window; older kinds are told apart by their fingerprint's start.
  const scripts = new Map<string, string>();

  if (found.length >= telemetryLimit) {
    logOnce(
      memory,
      now,
      `[errors] ${repository.owner}/${repository.name} filled the answer: some kinds may be missing`,
    );
  }

  for (const one of found) {
    const stage = stages.production.includes(one.script)
      ? "production"
      : stages.staging.includes(one.script)
        ? "staging"
        : null;

    if (stage === null) {
      continue;
    }

    const sample = unwrap(one.message);
    const key = fingerprint(one.script, sample);
    const known = counts[stage].get(key);

    if (known) {
      known.count += one.count;
    } else {
      counts[stage].set(key, { fingerprint: key, sample, count: one.count });
      scripts.set(key, one.script);
    }
  }

  // The kinds are recorded first: what is known stays known even if the post below fails.
  watch.recordKinds(repository.id, "staging", [...counts.staging.values()], now);
  watch.recordKinds(repository.id, "production", [...counts.production.values()], now);

  const webScript = stages.production[1] as string;
  const isWeb = (key: string) => {
    const script = scripts.get(key);

    return script !== undefined ? script === webScript : key.startsWith(fingerprint(webScript, ""));
  };

  // Told from the stored list, so kinds a refused post left behind are told with the next one.
  const waiting = watch.unannounced(repository.id, "production");

  if (waiting.length > 0) {
    const shown = waiting.slice(0, kindsShown).map((kind) => ({
      sample: kind.sample,
      // The window's count when it has one; a retry would otherwise show the stored count twice over.
      count: counts.production.get(kind.fingerprint)?.count ?? kind.count,
      target: isWeb(kind.fingerprint) ? ("web" as const) : ("api" as const),
    }));

    try {
      await deps.announce(repository, newErrorsMessage(repository.name, shown, waiting.length - shown.length));
    } catch (error) {
      if (!(error instanceof SlackApiError && neverSent.has(error.code))) {
        // The cursor stays, and the kinds stay unannounced: the next check tells them.
        memory.retryAt.set(repository.id, now + checkEveryMs);
        logOnce(
          memory,
          now,
          `[errors] could not tell Slack about ${repository.owner}/${repository.name}: ${cause(error)}`,
        );

        return;
      }

      // A message Slack will never take would hold the cursor for good, so these kinds are let go, once logged.
      logOnce(memory, now, `[errors] Slack would not take a message: ${error.code}`);
    }

    watch.markAnnounced(
      repository.id,
      "production",
      waiting.map((kind) => kind.fingerprint),
    );
  }

  memory.retryAt.delete(repository.id);
  watch.setCursor(repository.id, "production", to);
  watch.setCursor(repository.id, "staging", to);
}
