import { z } from "zod";
import { minProtectedLength, protectedHosts } from "./protect.ts";

const reservedPrefixes = [
  "FACTORY_",
  "GIT_",
  "SSH_",
  "LD_",
  "DYLD_",
  "NODE_",
  "NPM_",
  "ANTHROPIC_",
  "OPENAI_",
  "CODEX_",
  "COPILOT_",
  "CLAUDE_",
  "GITHUB_",
  "GH_",
  "BASH_",
] as const;
const reservedNames = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "PWD",
  "OLDPWD",
  "TMPDIR",
  "TMP",
  "TEMP",
  "TERM",
  "LANG",
  "LC_ALL",
  "TZ",
  "IFS",
  "ENV",
  "CDPATH",
  "PS4",
  "NO_COLOR",
  "CI",
]);

export const maxJobEnvironmentVariables = 20;
export const maxRepositorySecrets = 20;
// How many variables an agent may ask a person for at once.
export const maxSecretRequest = 5;

export const environmentName = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Z][A-Z0-9_]*$/, "Use capital letters, digits and underscores, starting with a letter")
  .refine(
    (name) => !reservedNames.has(name) && !reservedPrefixes.some((prefix) => name.startsWith(prefix)),
    "This name is used by the factory or the agent tools and cannot be set",
  );

export const environmentValue = z
  .string()
  .min(1)
  .max(4096)
  .refine((value) => !value.includes("\0"), "Values cannot contain NUL characters");

export const jobEnvironmentInput = z
  .array(
    z
      .object({
        name: environmentName,
        value: environmentValue,
        // Set to have the factory keep the value and give the job a stand-in.
        hosts: protectedHosts.optional(),
        inBody: z.boolean().optional(),
      })
      .strict()
      .refine(
        (entry) => !entry.hosts || entry.value.length >= minProtectedLength,
        `A value kept by the factory needs at least ${minProtectedLength} characters`,
      ),
  )
  .max(maxJobEnvironmentVariables)
  .refine(
    (entries) => new Set(entries.map((entry) => entry.name)).size === entries.length,
    "Each name can be set once",
  );

export type JobEnvironmentInput = z.infer<typeof jobEnvironmentInput>;

/** What a worker receives: a plain map. The worker validates it again with the same rules. */
export const jobEnvironmentMap = z
  .record(environmentName, environmentValue)
  // A job's own variables and its repository's secrets together.
  .refine((value) => Object.keys(value).length <= maxJobEnvironmentVariables + maxRepositorySecrets);

/** Replaces every occurrence of a secret value with a marker, longest first. Short values are ignored. */
export function maskSecrets(text: string, secrets: readonly string[]): string {
  let result = text;

  for (const secret of [...secrets].filter((value) => value.length >= 4).sort((a, b) => b.length - a.length)) {
    result = result.split(secret).join("••••");
  }

  return result;
}
