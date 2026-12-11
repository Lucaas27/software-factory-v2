import { z } from "zod";

export const providers = ["claude", "codex", "copilot"] as const;
export type Provider = (typeof providers)[number];
const providerList = z
  .array(z.enum(providers))
  .max(3)
  .refine((items) => new Set(items).size === items.length);
const identity = z.object({
  id: z.string().min(1),
  name: z.string(),
  providers: providerList,
});
const worker = identity.extend({
  status: z.enum(["pending", "active", "expired", "revoked"]),
  enrollmentExpiresAt: z.number().finite(),
});
const settings = z.object({
  version: z.number().int().nonnegative(),
  maxConcurrent: z.number().int().min(1).max(32),
  enabledProviders: providerList,
  deliveryMode: z.enum(["manual", "open_pr", "auto_merge"]),
  maxAttempts: z.number().int().min(1).max(20),
});
export type Worker = z.infer<typeof worker>;
export type Settings = z.infer<typeof settings>;

export class SettingsApiError extends Error {
  constructor(public readonly status: number | null) {
    super(
      status === 401 || status === 403
        ? "Your session cannot access this operation. Sign in again or check your access."
        : status === 409
          ? "The request conflicts with the current state."
          : status === 400 || status === 422
            ? "The request was rejected. Check the entered values."
            : "The request could not be completed.",
    );
  }
}

async function request(path: string, init?: RequestInit): Promise<Response> {
  let response: Response;

  try {
    response = await fetch(path, {
      ...init,
      cache: "no-store",
      credentials: "same-origin",
      redirect: "error",
    });
  } catch {
    throw new SettingsApiError(null);
  }

  if (!response.ok) {
    throw new SettingsApiError(response.status);
  }

  return response;
}

async function parse<T>(response: Response, schema: z.ZodType<T>): Promise<T> {
  try {
    return schema.parse(await response.json());
  } catch {
    throw new SettingsApiError(null);
  }
}

export async function listWorkers(cursor?: string) {
  const query = new URLSearchParams({ limit: "100" });

  if (cursor) {
    query.set("cursor", cursor);
  }

  const result = await parse(
    await request(`/api/v1/workers?${query}`),
    z.object({
      workers: z.array(worker),
      nextCursor: z.string().min(1).nullable(),
    }),
  );

  if (result.nextCursor === cursor) {
    throw new SettingsApiError(null);
  }

  return result;
}

export async function enrollWorker(name: string, selected: Provider[]) {
  return parse(
    await request("/api/v1/workers/enrollments", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, providers: selected }),
    }),
    z.object({
      worker: identity,
      token: z.string().min(1),
      expiresAt: z.number().finite(),
    }),
  );
}

export async function revokeWorker(id: string) {
  if (id === "." || id === "..") {
    throw new SettingsApiError(null);
  }

  const response = await request(`/api/v1/workers/${encodeURIComponent(id)}`, { method: "DELETE" });

  if (response.status !== 204) {
    throw new SettingsApiError(null);
  }
}

export async function getSettings(): Promise<Settings> {
  return (await parse(await request("/api/v1/settings"), z.object({ settings }))).settings;
}

export async function saveSettings(
  value: Pick<Settings, "version" | "maxConcurrent" | "enabledProviders"> & {
    deliveryMode?: "manual" | "open_pr" | "auto_merge";
    maxAttempts?: number;
  },
) {
  return (
    await parse(
      await request("/api/v1/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(value),
      }),
      z.object({ settings }),
    )
  ).settings;
}
