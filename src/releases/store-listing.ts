import { z } from "zod";

// What an app's store listing (apps/mobile/store.config.json, the file EAS Metadata pushes) says that the owner should
// see before tapping Submit: the name, the age rating the answers lead to, and the screenshots. Everything in the file
// is the repository's own text, so callers show it as plain text and cut it.

export type StoreListing = {
  name: string;
  // About: Apple decides the real rating from the answers.
  rating: string;
  // The answers above their lowest value, each as `question: answer`.
  raisedBy: string[];
  screenshots: number;
};

const path = "apps/mobile/store.config.json";
const listing = z.object({
  title: z.string().trim().min(1),
  screenshots: z
    .object({ APP_IPHONE_67: z.array(z.unknown()).default([]) })
    .partial()
    .default({}),
});
const config = z.object({
  apple: z.object({
    advisory: z.record(z.string(), z.union([z.string(), z.boolean(), z.number(), z.null()])).default({}),
    // Apps made before the UK default still have the US key.
    info: z.union([
      z.object({ "en-GB": listing }),
      z.object({ "en-US": listing }).transform((info) => ({ "en-GB": info["en-US"] })),
    ]),
  }),
});

const ratings = ["4+", "12+", "17+", "18+"] as const;
type Answer = string | boolean | number | null;
type Rating = (typeof ratings)[number];

// One table for the rating. An answer at its lowest value (NONE, false, 0) changes nothing; any other answer raises
// the rating to the level in this table, and the strongest wins. Answers the table does not know about count as 12+.
// Apple decides the real rating, so the message says "about".
const raises: Record<string, { mild: Rating; strong: Rating }> = {
  gambling: { mild: "18+", strong: "18+" },
  gamblingSimulated: { mild: "12+", strong: "17+" },
  seventeenPlus: { mild: "17+", strong: "17+" },
  sexualContentGraphicAndNudity: { mild: "17+", strong: "18+" },
  sexualContentOrNudity: { mild: "12+", strong: "17+" },
  matureOrSuggestiveThemes: { mild: "12+", strong: "17+" },
  violenceRealisticProlongedGraphicOrSadistic: { mild: "17+", strong: "18+" },
  violenceRealistic: { mild: "12+", strong: "17+" },
  alcoholTobaccoOrDrugUseOrReferences: { mild: "12+", strong: "17+" },
  profanityOrCrudeHumor: { mild: "12+", strong: "17+" },
  horrorOrFearThemes: { mild: "12+", strong: "17+" },
  medicalOrTreatmentInformation: { mild: "12+", strong: "17+" },
  violenceCartoonOrFantasy: { mild: "12+", strong: "17+" },
  contests: { mild: "12+", strong: "17+" },
  unrestrictedWebAccess: { mild: "17+", strong: "17+" },
};
const lowest = (answer: Answer) =>
  answer === null ||
  answer === false ||
  answer === 0 ||
  (typeof answer === "string" && ["NONE", "", "false"].includes(answer));

/** The rating the answers lead to, and the answers that raise it. */
export function ageRating(advisory: Record<string, Answer>): {
  rating: string;
  raisedBy: string[];
} {
  let level = 0;
  const raisedBy: string[] = [];

  for (const [question, answer] of Object.entries(advisory)) {
    if (lowest(answer)) {
      continue;
    }

    const row = raises[question];
    const strong = typeof answer === "string" && answer === "FREQUENT_OR_INTENSE";
    const found: Rating = row ? (strong ? row.strong : row.mild) : "12+";

    level = Math.max(level, ratings.indexOf(found));
    raisedBy.push(`${question}: ${String(answer)}`);
  }

  return { rating: ratings[level] ?? "4+", raisedBy };
}

/** A GitHub that cannot answer is an error; a file that is not there is null, so the owner is told it is missing. */
export async function readStoreListing(
  github: { file(owner: string, name: string, path: string, commit: string): Promise<string> },
  repository: { owner: string; name: string },
  sha: string,
): Promise<StoreListing | null> {
  let text: string;

  try {
    text = await github.file(repository.owner, repository.name, path, sha);
  } catch (error) {
    if (error instanceof Error && /answered 404/.test(error.message)) {
      return null;
    }

    throw error;
  }

  let parsed: unknown;

  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }

  const found = config.safeParse(parsed);

  if (!found.success) {
    return null;
  }

  const { info, advisory } = found.data.apple;

  return {
    name: info["en-GB"].title,
    ...ageRating(advisory),
    screenshots: info["en-GB"].screenshots.APP_IPHONE_67?.length ?? 0,
  };
}
