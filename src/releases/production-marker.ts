import { z } from "zod";
import { actionsBot } from "./marker.ts";

// The one-line comment an app repository's production workflows leave on a commit. This is a copy of the template's
// parser (templates/app/scripts/production-marker.mjs); a test feeds it the template's own output so the two stay equal.

const reasonMax = 300;
// [^\n\r] rather than "." so U+2028 and U+2029 do not stop the match.
const line = /<!-- factory-production (\{[^\n\r]*?\}) -->/g;
const isoTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

// Public https addresses only: no path, port or trailing slash. The same pattern as the template's.
const address = z.string().regex(/^https:\/\/[a-z0-9.-]{1,200}$/);

/** A value that is read when valid and dropped (not refused) when it is not. */
function leniently<T extends z.ZodType>(schema: T) {
  return schema.optional().catch(undefined);
}

const productionMarker = z.object({
  step: z.enum(["setup", "release", "restore", "store"]),
  ok: z.boolean(),
  version: z
    .string()
    .regex(/^\d{1,6}\.\d{1,6}\.\d{1,6}$/)
    .optional(),
  kind: z.enum(["update", "build", "none"]).optional(),
  rolledBack: z.boolean().optional(),
  // The API and web app are live on this commit after the run, even when the phone step failed.
  deployed: z.boolean().optional(),
  bookmark: z
    .string()
    .regex(/^[A-Za-z0-9-]{1,128}$/)
    .optional(),
  bookmarkAt: z
    .string()
    .regex(isoTime)
    .refine((value) => !Number.isNaN(Date.parse(value)))
    .optional(),
  // Longer than 300 is cut, as the template does.
  reason: z
    .string()
    .transform((value) => value.slice(0, reasonMax))
    .optional(),
  fingerprint: z.string().max(128).optional(),
  // Where the App Store review stands, for the store step. A value the factory does not know is left out.
  state: leniently(z.enum(["waiting_for_build", "submitted", "in_review", "approved", "rejected", "cancelled"])),
  // The App Store app's id, digits only.
  appId: leniently(z.string().regex(/^\d{1,20}$/)),
  // Like the template, a bad address or database id is left out and never hides the result of a run.
  apiUrl: leniently(address),
  webUrl: leniently(address),
  databaseId: leniently(z.string().regex(/^[0-9a-f-]{36}$/)),
});

export type ProductionMarker = z.infer<typeof productionMarker>;
export type ProductionStep = ProductionMarker["step"];

/** The last marker in a text wins, so a comment quoting an older one cannot override it. */
export function parseProductionMarker(text: string): ProductionMarker | null {
  const last = [...text.matchAll(line)].at(-1);

  if (!last?.[1]) {
    return null;
  }

  try {
    const parsed = productionMarker.safeParse(JSON.parse(last[1]));

    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** The newest marker of one step among a commit's comments, from the Actions bot only. Comments are read oldest first. */
export function lastProductionMarker(
  comments: { id?: number; author: string; bot?: boolean; body: string }[],
  step: ProductionStep,
): ProductionMarker | null {
  let found: ProductionMarker | null = null;

  for (const comment of [...comments].sort((a, b) => (a.id ?? 0) - (b.id ?? 0))) {
    if (comment.author !== actionsBot || comment.bot !== true) {
      continue;
    }

    const parsed = parseProductionMarker(comment.body);

    if (parsed?.step === step) {
      found = parsed;
    }
  }

  return found;
}
