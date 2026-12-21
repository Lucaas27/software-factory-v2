import { z } from "zod";

// The one-line comment an app repository's staging workflow leaves on a commit. This is a copy of the template's
// parser (templates/app/scripts/release-marker.mjs); a test feeds it the template's own output so the two stay equal.

const reasonMax = 300;
// [^\n\r] rather than "." so U+2028 and U+2029 do not stop the match.
const line = /<!-- factory-release (\{[^\n\r]*?\}) -->/g;
// What Actions writes comments as. Anyone can comment on a public repository, so nobody else is believed.
export const actionsBot = "github-actions[bot]";

const https = z
  .string()
  .max(500)
  .refine((value) => {
    try {
      return new URL(value).protocol === "https:";
    } catch {
      return false;
    }
  });

const releaseMarker = z.object({
  kind: z.enum(["update", "build", "none"]),
  ok: z.boolean(),
  preview: https.optional(),
  // The phone app as a web page on staging.
  phonePreview: https.optional(),
  // Longer than 300 is cut, as the template does.
  reason: z
    .string()
    .transform((value) => value.slice(0, reasonMax))
    .optional(),
  fingerprint: z.string().max(128).optional(),
  // The phone steps still to do: staging released the web app and the API, and the phone waits for these.
  waiting: z
    .array(z.enum(["app_store_connect_key", "expo_project"]))
    .max(2)
    .optional(),
});

export type ReleaseMarker = z.infer<typeof releaseMarker>;

/** The last marker in a text wins, so a comment quoting an older one cannot override it. */
export function parseReleaseMarker(text: string): ReleaseMarker | null {
  const last = [...text.matchAll(line)].at(-1);

  if (!last?.[1]) {
    return null;
  }

  try {
    const parsed = releaseMarker.safeParse(JSON.parse(last[1]));

    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** The newest marker among a commit's comments, from the Actions bot only. Comments are read oldest first. */
export function lastReleaseMarker(
  comments: { id?: number; author: string; bot?: boolean; body: string }[],
): ReleaseMarker | null {
  let found: ReleaseMarker | null = null;

  for (const comment of [...comments].sort((a, b) => (a.id ?? 0) - (b.id ?? 0))) {
    if (comment.author !== actionsBot || comment.bot !== true) {
      continue;
    }

    found = parseReleaseMarker(comment.body) ?? found;
  }

  return found;
}
