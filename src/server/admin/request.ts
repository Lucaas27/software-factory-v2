import { z } from "zod";
import { type AuditType, auditTypes } from "../../audit-types.ts";
import { listJobsInput } from "../../jobs/model.ts";
import type { SettingsStore } from "../../storage/settings.ts";
import { RequestError } from "../http.ts";

export function query(request: Request, allowed: string[]): URLSearchParams {
  const search = new URL(request.url).searchParams;

  for (const key of search.keys()) {
    if (!allowed.includes(key) || search.getAll(key).length !== 1) {
      throw new RequestError(400, "invalid_query", "Invalid query");
    }
  }

  return search;
}

export const auditType = z.enum(Object.keys(auditTypes) as [AuditType, ...AuditType[]]);

export function limitFrom(search: URLSearchParams): number {
  const value = search.get("limit");

  if (value === null) {
    return 50;
  }

  if (!/^[1-9]\d{0,2}$/.test(value) || Number(value) > 100) {
    throw new RequestError(400, "invalid_query", "Invalid query");
  }

  return Number(value);
}

export function decodeCursor(value: string) {
  try {
    if (!/^[A-Za-z0-9_-]{1,512}$/.test(value)) {
      throw new Error("Invalid cursor");
    }

    const raw = Buffer.from(value, "base64url");
    if (raw.toString("base64url") !== value) {
      throw new Error("Invalid cursor");
    }

    return listJobsInput.shape.cursor.unwrap().parse(JSON.parse(raw.toString("utf8")));
  } catch {
    throw new RequestError(400, "invalid_cursor", "Invalid cursor");
  }
}

export const jobProviders = z.enum(["claude", "codex", "copilot"]);

export function assertEnabled(settings: Pick<SettingsStore, "get">, provider: string): void {
  if (!(settings.get().enabledProviders as string[]).includes(provider)) {
    throw new RequestError(409, "provider_disabled", "That agent is switched off in Settings");
  }
}

export const deliveryWords: Record<string, string> = {
  inherit: "the default",
  manual: "keep the branch",
  open_pr: "open a pull request",
  auto_merge: "open and merge a pull request",
};

/** Without sign-in or a user of their own, agents could read the factory's key, so it keeps nothing for them. */
export function assertCanProtect(allowed: boolean | undefined, wanted: boolean): void {
  if (wanted && !allowed) {
    throw new RequestError(
      409,
      "protection_unavailable",
      "Keeping a secret in the factory needs sign-in switched on and agents running as their own user",
    );
  }
}
