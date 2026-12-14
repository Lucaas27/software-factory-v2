import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { open } from "../secrets/crypto.ts";
import type { Protection } from "../secrets/protect.ts";
import { SecretsNotConfiguredError } from "./jobs.ts";
import { protectionFrom } from "./protection.ts";

export type EnvironmentEntry = {
  name: string;
  value: string;
  // Set when the factory keeps the value, and the job gets a stand-in.
  protection: Protection | null;
  fromRepository: boolean;
};

const row = z.object({ name: z.string(), sealed: z.string(), hosts: z.string().nullable(), in_body: z.number() });

/** The repository's secrets, then the job's own variables over them, opened. For the claim and the proxy only. */
export function openEnvironment(db: DatabaseSync, key: Buffer | undefined, jobId: string): EnvironmentEntry[] {
  const { repository_id: repositoryId } = z
    .object({ repository_id: z.string() })
    .parse(db.prepare("SELECT repository_id FROM jobs WHERE id = ?").get(jobId));
  const entries = new Map<string, EnvironmentEntry>();
  const read = (sql: string, id: string, context: (name: string) => string, fromRepository: boolean) => {
    for (const found of db.prepare(sql).all(id)) {
      const { name, sealed, ...rest } = row.parse(found);

      if (!key) {
        throw new SecretsNotConfiguredError();
      }

      entries.set(name, {
        name,
        value: open(key, sealed, context(name)),
        protection: protectionFrom(rest),
        fromRepository,
      });
    }
  };

  read(
    "SELECT name, sealed, hosts, in_body FROM repository_secrets WHERE repository_id = ?",
    repositoryId,
    (name) => `repository:${repositoryId}:${name}`,
    true,
  );
  read(
    "SELECT name, sealed, hosts, in_body FROM job_environment WHERE job_id = ?",
    jobId,
    (name) => `${jobId}:${name}`,
    false,
  );

  return [...entries.values()].sort((a, b) => (a.name < b.name ? -1 : 1));
}
