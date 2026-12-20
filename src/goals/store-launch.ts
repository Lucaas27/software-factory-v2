import type { GoalPlan } from "./plan.ts";

// The fixed shape of an app's first App Store launch. Loaded by the worker, so keep it type-strip safe.

export const launchParts = ["pages", "listing", "screenshots", "reviewer", "audit-1", "audit-2"] as const;

export type LaunchPart = (typeof launchParts)[number];

// The reviewer account is only for apps with sign-in, so a plan may leave it out.
const required = launchParts.filter((part) => part !== "reviewer");

/** Rules the planner gets for a launch goal. The jobs carry these facts too, so write them into each description. */
export const storeLaunchRules = [
  "This goal prepares the app for the App Store. Its plan must contain these jobs, adapted to the app. You may add " +
    'jobs but never drop one. Give every one of them "launchPart", set to the value after its number (a job you add ' +
    "has no launchPart, and no other job may have one). Put the facts a job needs in its own description.",
  '1. launchPart "pages": the privacy and support pages. Edit `privacyPage` in apps/api/src/features/pages/privacy.ts ' +
    "and `supportPage` in apps/api/src/features/pages/support.ts so they describe what this app does and collects.",
  '2. launchPart "listing": the store listing in apps/mobile/store.config.json (EAS Metadata). It holds the name ' +
    '("title"), subtitle, description, keywords, categories, age-rating answers ("advisory") and the review ' +
    "notes. The title and subtitle are at most 30 characters, the keywords at most 100 characters joined with " +
    "commas, the description at most 4000. The review section holds only demoRequired and notes. Also write a " +
    "draft of the App Privacy answers in apps/mobile/store/app-privacy.md: the owner copies them into App Store " +
    "Connect, which has no API for them. Propose the name and the age rating; the owner may change them later.",
  '3. launchPart "screenshots": 3 to 10 store screenshots, taken from the running app with sample data at 430x932 ' +
    "points and a scale of 3, saved as PNG files of exactly 1290x2796 pixels in apps/mobile/store/screenshots/en-GB/*.png. " +
    'List them under info["en-GB"].screenshots.APP_IPHONE_67 in store.config.json, with paths relative to apps/mobile. ' +
    "Depends on the listing job.",
  '4. launchPart "reviewer": only when the app has sign-in. Apple\'s reviewer signs in as the address ' +
    "app-review@example.com (the exported `reviewerEmail` in apps/api/src/auth/auth.ts). That account must show " +
    "sample data, made for this app, so the reviewer sees the app in use. Skip this job when the app has no sign-in.",
  '5. launchPart "audit-1" and "audit-2": two security audits as two separate jobs. "audit-2" depends on "audit-1" ' +
    "and must not read the first one's notes, so it starts fresh. Each audit fixes what it can and lists the rest " +
    "in its notes.",
  "Commit no personal details anywhere: no names, phone numbers, addresses or URLs, and no email except " +
    "app-review@example.com. The contact details Apple needs are added by the workflow when it submits. " +
    "`npm run check` in apps/mobile's template validates the listing with scripts/store-check.mjs; it must pass.",
].join("\n\n");

/** What is wrong with a launch plan, or null. With `launch` false, the plan must carry no launch part at all. */
export function storeLaunchProblem(plan: GoalPlan, launch = true): string | null {
  const parts = plan.jobs.flatMap((job) => (job.launchPart ? [job.launchPart] : []));

  if (!launch) {
    return parts.length ? 'jobs: only a goal that launches an app to the App Store has "launchPart"' : null;
  }

  for (const part of required) {
    const count = parts.filter((found) => found === part).length;

    if (count !== 1) {
      return `jobs: the launch needs exactly one job with "launchPart": "${part}", and the plan has ${count}`;
    }
  }

  if (parts.filter((part) => part === "reviewer").length > 1) {
    return 'jobs: the launch has more than one job with "launchPart": "reviewer"';
  }

  const first = plan.jobs.findIndex((job) => job.launchPart === "audit-1");
  const second = plan.jobs.find((job) => job.launchPart === "audit-2");

  return second?.dependsOn.includes(first) ? null : 'jobs: the "audit-2" job must depend on the "audit-1" job';
}
