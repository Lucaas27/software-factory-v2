import { z } from "zod";
import { designMissing, goalPlan, productProblem } from "../goals/plan.ts";
import { stopWords } from "../lead/decision.ts";
import { bundleId } from "../server/app-template.ts";
import type { SlackNotice, SlackPending } from "../storage/slack.ts";

// What the owner reads in Slack. Anything an agent or a ticket wrote sits in a plain_text field, which Slack does not
// read for mentions, links or formatting. `text` is what a phone shows and Slack reads it as markup, so it holds only
// fixed words and a number.

type Plain = { type: "plain_text"; text: string; emoji: false };
type Block =
  | { type: "section"; text: Plain | { type: "mrkdwn"; text: string; verbatim: true } }
  | { type: "context"; elements: Plain[] }
  | { type: "actions"; elements: object[] };

export type SlackText = { text: string; blocks: Block[]; unfurl_links: false; unfurl_media: false };

const plain = (text: string, max = 2_900): Plain => ({ type: "plain_text", text: text.slice(0, max), emoji: false });
// What one section holds. An Allow is only offered when everything it lets through fits, whole.
const sectionMax = 2_900;
const shownMatches = 8;
const designBriefMax = 600;
const section = (text: string): Block => ({ type: "section", text: plain(text) });
const message = (text: string, blocks: Block[]): SlackText => ({
  text,
  blocks,
  unfurl_links: false,
  unfurl_media: false,
});

export function itemMessage(item: SlackPending, origin?: string): SlackText {
  const number = item.number === null ? "" : ` #${item.number}`;
  const headline =
    item.kind === "question"
      ? `An agent asks on job${number}.`
      : `Factory needs you${number ? ` on job${number}` : ""}.`;
  const path = item.goalId
    ? `/goals/${encodeURIComponent(item.goalId)}`
    : `/work#job-${encodeURIComponent(item.jobId ?? "")}`;
  const blocks: Block[] = [section(`${headline}\n${item.title}`), section(item.question)];

  if (item.recommendation) {
    blocks.push(section(`It recommends: ${item.recommendation}`));
  }
  if (item.stops.length) {
    blocks.push(section(`This touches ${item.stops.map((stop) => stopWords[stop]).join(" and ")}.`));
  }
  const lines = item.matches.map((match) => `${match.path}\n  ${match.line}`);
  const flagged = lines.slice(0, shownMatches).join("\n");
  const whole = lines.length <= shownMatches && flagged.length <= sectionMax && item.question.length <= sectionMax;
  const allowable = item.kind === "item" && item.stops.length > 0 && !item.secrets;

  if (lines.length) {
    blocks.push(section(flagged));
  }
  if (item.reason) {
    blocks.push({ type: "context", elements: [plain(item.reason, 1_500)] });
  }

  blocks.push({
    type: "context",
    elements: [
      plain(
        item.secrets
          ? "It asks for a secret. Open the dashboard to give it: secrets are not taken from Slack."
          : allowable && !whole
            ? "There is more here than fits in Slack. Open the dashboard to read all of it and allow it in the dashboard, or reply in this thread. A reply never allows it."
            : item.stops.length
              ? "Press Allow to let it through, or reply in this thread. A reply never allows it."
              : "Reply in this thread.",
      ),
    ],
  });

  if (allowable && whole) {
    blocks.push({
      type: "actions",
      elements: [
        {
          type: "button",
          action_id: "allow",
          style: "primary",
          text: plain("Allow"),
          value: item.ref,
          confirm: {
            title: plain("Allow this?"),
            text: plain(`It touches ${item.stops.map((stop) => stopWords[stop]).join(" and ")}.`, 290),
            confirm: plain("Allow"),
            deny: plain("Cancel"),
          },
        },
      ],
    });
  }

  if (origin) {
    blocks.push({
      type: "section",
      text: { type: "mrkdwn", text: `<${origin}${path}|Open in Factory>`, verbatim: true },
    });
  }

  return message(headline, blocks);
}

/**
 * A product's brief and its goals, to approve. `question` holds the plan as it was stored. Once `settled`, a design is
 * named without its screens, and without its link unless the goal is still a draft: approving or cancelling deletes
 * the stored design, while an older version of a draft can still be opened.
 */
export function briefMessage(pending: SlackPending, origin?: string, settled = false): SlackText {
  const plan = goalPlan.parse(JSON.parse(pending.question));
  const version = pending.designVersion;
  const headline = version === null ? "A product brief is ready for you." : `Design v${version} is ready.`;
  const brief = plan.brief ?? plan.summary;
  const steps = plan.phases ?? plan.jobs;
  // A plain address: Slack makes it a link, and the title next to it stays plain text.
  const open =
    origin && pending.goalId
      ? `Open on your phone → ${origin}/design/${encodeURIComponent(pending.goalId)}/v${version}/index.html`
      : "Open the factory's dashboard to see it.";
  const blocks: Block[] = [
    section(
      version === null
        ? `${headline}\n${pending.title}`
        : settled
          ? `Design v${version} for ${pending.title}.`
          : `Design v${version} for ${pending.title} is ready: brief, ${pending.screens} screens, ${steps.length} goals. ${open}`,
    ),
  ];

  // The address above is plain text, which a phone may not open with a tap. This link is built only from the trusted
  // origin, an encoded id and a number, so nothing in it can break Slack's link syntax.
  if (version !== null && (!settled || pending.draft) && origin && pending.goalId) {
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: `<${origin}/design/${encodeURIComponent(pending.goalId)}/v${version}/index.html|Open the design>`,
        verbatim: true,
      },
    });
  }

  if (pending.recommendation) {
    blocks.push(section(`The planner says:\n${pending.recommendation}`));
  }

  if (version !== null) {
    // The whole brief is in the design; the message only says what it is about. Cut by characters, not UTF-16
    // units, so an emoji is never split in half.
    const characters = Array.from(brief);
    blocks.push(
      section(characters.length > designBriefMax ? `${characters.slice(0, designBriefMax).join("")}…` : brief),
    );
  } else {
    for (let at = 0; at < brief.length; at += sectionMax) {
      blocks.push(section(brief.slice(at, at + sectionMax)));
    }
  }

  blocks.push(section(plan.phases ? "The goals, in the order they are built:" : "The jobs:"));
  // Each with what it tells its planner to do: that is part of what an Approve lets through.
  const shown = steps.map((step, index) => `${index + 1}. ${step.title}\n${step.description}`);

  for (const step of shown.slice(0, 30)) {
    blocks.push(section(step));
  }

  // A new product's pack can be refused while its plan is kept: there is then nothing to commit.
  const missing = pending.design === "new" && version === null;
  const complete = productProblem(plan) === null && !missing;
  const whole = shown.every((step) => step.length <= sectionMax) && shown.length <= 30;
  blocks.push({
    type: "context",
    elements: [
      plain(
        missing
          ? designMissing
          : !complete
            ? "This has no brief to approve. Open the dashboard, or reply in this thread to have it written again."
            : whole
              ? "Approve to start, or reply in this thread to change it."
              : "There is more here than fits in Slack. Approve it in the dashboard, or reply in this thread to change it.",
      ),
    ],
  });

  if (complete && whole) {
    blocks.push({
      type: "actions",
      elements: [
        {
          type: "button",
          action_id: "approve_brief",
          style: "primary",
          text: plain("Approve"),
          value: pending.ref,
          confirm: {
            title: plain("Approve this?"),
            text: plain(
              pending.design === "new"
                ? "This creates the repository and starts the first goal."
                : "The first goal is planned right away.",
            ),
            confirm: plain("Approve"),
            deny: plain("Cancel"),
          },
        },
      ],
    });
  }

  if (origin && pending.goalId) {
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: `<${origin}/goals/${encodeURIComponent(pending.goalId)}|Open in Factory>`,
        verbatim: true,
      },
    });
  }

  return message(headline, blocks);
}

const lookShows = z.object({
  product: z.string(),
  links: z.array(z.string()),
  web: z.string().nullish(),
  phone: z.string().nullish(),
});
// Addresses come from the database: only a plain https one becomes a link, so none can break Slack's link syntax.
const plainHttps = (url: string | null | undefined): url is string =>
  typeof url === "string" && /^https:\/\/[^\s|<>]+$/.test(url);

/**
 * Goal 1 of a product is built: the owner checks it against the design before the next goal starts. It links staging:
 * the website, the phone app published as a web page (there is no phone build yet), and the design's mockups, which
 * staging serves beside the phone app.
 */
export function lookMessage(pending: SlackPending, origin?: string): SlackText {
  const { product, links, web, phone } = lookShows.parse(JSON.parse(pending.question));
  const headline = "Goal 1 is built. Check it matches the design.";
  const blocks: Block[] = [
    section(
      `Goal 1 of ${product} is built: ${pending.title}. Check it matches the design, then tap Looks right to start ` +
        "the next goal. Reply here with what is wrong to have it fixed.",
    ),
  ];

  const staging = [
    ...(plainHttps(web) ? [`<${web}|Website>`] : []),
    ...(plainHttps(phone) ? [`<${phone}|Phone app>`, `<${phone.replace(/\/$/, "")}/design/|Design>`] : []),
  ];

  if (staging.length) {
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: `Look at it on staging: ${staging.join(" · ")}.${plainHttps(phone) ? " Open the phone app on your phone." : ""}`,
        verbatim: true,
      },
    });
  }

  const tappable = links.filter(plainHttps).map((url) => {
    const number = /\/(\d+)\/?$/.exec(url)?.[1];

    return `<${url}|${number ? `#${number}` : "Pull request"}>`;
  });

  if (tappable.length) {
    blocks.push({
      type: "section",
      text: { type: "mrkdwn", text: `Pull requests: ${tappable.join(" ")}`, verbatim: true },
    });
  }

  blocks.push(
    { type: "context", elements: [plain("Tap Looks right, or reply in this thread.")] },
    {
      type: "actions",
      elements: [
        {
          type: "button",
          action_id: "looks_right",
          style: "primary",
          text: plain("Looks right"),
          value: pending.ref,
          confirm: {
            title: plain("Does it look right?"),
            text: plain("The next goal starts now."),
            confirm: plain("Looks right"),
            deny: plain("Cancel"),
          },
        },
      ],
    },
  );

  if (origin && pending.goalId) {
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: `<${origin}/goals/${encodeURIComponent(pending.goalId)}|Open in Factory>`,
        verbatim: true,
      },
    });
  }

  return message(headline, blocks);
}

/** A design's planner gave up. A reply in the thread has it tried again. */
export function designFailedMessage(pending: SlackPending, origin?: string): SlackText {
  const headline = "I couldn't finish a design.";
  const blocks: Block[] = [
    section(`I couldn't finish the design for ${pending.title}. Reply here to have it tried again.`),
    { type: "context", elements: [plain("Reply in this thread.")] },
  ];

  if (origin && pending.goalId) {
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: `<${origin}/goals/${encodeURIComponent(pending.goalId)}|Open in Factory>`,
        verbatim: true,
      },
    });
  }

  return message(headline, blocks);
}

const proposalShows = z.object({
  repository: z.string(),
  version: z.string(),
  notes: z.string(),
  databaseChange: z.string(),
  sha: z.string(),
  lastOkSha: z.string().nullable(),
  bookmarkAt: z.string().nullish(),
});
const proposalChangesMax = 10;

/** The change lines of release notes: their bullets, without the markdown around them. */
function changeLines(notes: string): string[] {
  return (
    notes
      .split("\n")
      .map((text) => /^\s*[*-]\s+(.*\S)\s*$/.exec(text)?.[1])
      .filter((text): text is string => text !== undefined)
      // The notes end each line with a link to its pull request, which plain text would show as raw markup.
      .map((text) => text.replace(/\s*\(\[#\d+\]\([^)]*\)\)\s*$/, ""))
  );
}

/**
 * A release is ready for production. The title, the notes and the database change come from commits and migrations,
 * so they are plain text; only the commit link is markup. Its ref says which button it offers: `<id>:setup` offers
 * Set up production, `<id>:release` offers Release.
 */
export function proposalMessage(pending: SlackPending): SlackText {
  const shows = proposalShows.parse(JSON.parse(pending.question));
  const id = pending.ref.split(":")[0] ?? "";
  const offersRelease = pending.ref.endsWith(":release");
  const changes = changeLines(shows.notes);
  const listed = changes.slice(0, proposalChangesMax).map((change) => `• ${change}`);
  const more = changes.length - listed.length;
  const blocks: Block[] = [
    section(`${pending.title} v${shows.version} is ready for production.`),
    section(
      listed.length
        ? `What changed:\n${listed.join("\n")}${more > 0 ? `\nand ${more} more` : ""}`
        : "What changed: nothing listed.",
    ),
    section("Staging ran this commit without problems."),
    section(`Database: ${shows.databaseChange}`),
  ];

  if (shows.lastOkSha && shows.lastOkSha !== shows.sha) {
    blocks.push(section("Staging has newer commits; Release still sends this one."));
  }

  // Both come from the database; a commit link is only made from what has the shape of one.
  if (/^[0-9a-f]{7,64}$/.test(shows.sha) && /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/.test(shows.repository)) {
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: `<https://github.com/${shows.repository}/commit/${shows.sha}|Commit>`,
        verbatim: true,
      },
    });
  }

  const label = offersRelease ? "Release" : "Set up production";
  blocks.push(
    {
      type: "context",
      elements: [
        plain(
          offersRelease ? "Tap Release or Not yet." : "Production is not set up yet. Tap Set up production or Not yet.",
        ),
      ],
    },
    {
      type: "actions",
      elements: [
        {
          type: "button",
          action_id: offersRelease ? "release" : "set_up_production",
          style: "primary",
          text: plain(label),
          value: id,
          confirm: {
            title: plain(offersRelease ? `Release v${shows.version}?` : "Set up production?"),
            text: plain(
              offersRelease
                ? "It goes live for everyone. If its checks fail, the previous version is put back."
                : "This creates the production Worker, database and bucket, once, and puts up the proposed version. Tap Release after it to run its database changes and make it live.",
            ),
            confirm: plain(label),
            deny: plain("Cancel"),
          },
        },
        { type: "button", action_id: "not_yet", text: plain("Not yet"), value: id },
      ],
    },
  );

  return message("A release is ready for production.", blocks);
}

const storeShows = z.object({
  repository: z.string(),
  version: z.string().nullable(),
  sha: z.string(),
  listing: z
    .object({ name: z.string(), rating: z.string(), raisedBy: z.array(z.string()), screenshots: z.number().int() })
    .nullable(),
  first: z.union([z.boolean(), z.number()]),
});
// The listing's text is the repository's own, so each value is cut.
const storeValueMax = 120;
const storeRaisedMax = 12;
const cut = (text: string) => text.slice(0, storeValueMax);

/**
 * The offer to send the app to Apple's review, after a release. The name and the age-rating answers come from the
 * repository, so they sit in plain text and are cut. Its ref is the submission's id; later kinds of store message add
 * a suffix after a colon. The button value is the id.
 */
export function storeOfferMessage(pending: SlackPending): SlackText {
  const shows = storeShows.parse(JSON.parse(pending.question));
  const id = pending.ref.split(":")[0] ?? "";
  const listing = shows.listing;
  const raised = listing?.raisedBy.slice(0, storeRaisedMax) ?? [];
  const blocks: Block[] = [
    section(`${cut(pending.title)}${shows.version ? ` v${cut(shows.version)}` : ""} is ready to go to the App Store.`),
  ];

  if (listing) {
    blocks.push(
      section(`Name: ${cut(listing.name)}`),
      section(
        `Age rating (about): ${cut(listing.rating)}. Apple decides the real rating.${
          raised.length ? `\nThese answers raise it:\n${raised.map((line) => `• ${cut(line)}`).join("\n")}` : ""
        }`,
      ),
      section(`Screenshots: ${listing.screenshots}`),
    );
  }

  blocks.push(section("Price: Free. For a paid app, set the price in App Store Connect before you tap."));

  if (shows.first) {
    blocks.push(
      section(
        "App Privacy: Apple wants your answers once, and they cannot be sent for you. Copy the draft answers into App Store Connect before you tap.",
      ),
    );

    const links = ["<https://appstoreconnect.apple.com/apps|App Store Connect>"];

    // Both come from the database; a link is only made from what has the shape of the thing it names.
    if (/^[0-9a-f]{7,64}$/.test(shows.sha) && /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/.test(shows.repository)) {
      links.push(
        `<https://github.com/${shows.repository}/blob/${shows.sha}/apps/mobile/store/app-privacy.md|Draft answers>`,
      );
    }

    blocks.push({ type: "section", text: { type: "mrkdwn", text: links.join("  "), verbatim: true } });
  }

  blocks.push(
    { type: "context", elements: [plain("Tap Submit to Apple or Not now. To change the name or rating, reply here.")] },
    {
      type: "actions",
      elements: [
        {
          type: "button",
          action_id: "submit_to_apple",
          style: "primary",
          text: plain("Submit to Apple"),
          value: id,
          confirm: {
            title: plain("Submit to Apple?"),
            text: plain("This sends the app to Apple's review. Once approved, it goes live at once."),
            confirm: plain("Submit to Apple"),
            deny: plain("Cancel"),
          },
        },
        { type: "button", action_id: "not_now_apple", text: plain("Not now"), value: id },
      ],
    },
  );

  return message("An app is ready to submit to Apple.", blocks);
}

/** A time as the owner reads it: UTC, to the minute. Anything that is not a time is left out. */
export function readableTime(iso: string | null | undefined): string | null {
  const time = Date.parse(iso ?? "");

  return Number.isNaN(time) ? null : `${new Date(time).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/**
 * The offer to restore the database after a failed release. Its button restores to the release's own restore point,
 * which the click does not carry; it says what that undoes: everything written since the point's time.
 */
export function restoreOfferMessage(pending: SlackPending): SlackText {
  const shows = proposalShows.parse(JSON.parse(pending.question));
  const id = pending.ref.split(":")[0] ?? "";
  const since = readableTime(shows.bookmarkAt) ?? "the restore point";
  const undo = `This would undo everything written to the production database since ${since}, including by your users.`;

  return message("The production database can be restored.", [
    section(`${pending.title} v${shows.version}: the database can be put back to how it was before this release.`),
    section(undo),
    { type: "context", elements: [plain("Tap Restore database only if you want that.")] },
    {
      type: "actions",
      elements: [
        {
          type: "button",
          action_id: "restore_database",
          style: "danger",
          text: plain("Restore database"),
          value: id,
          confirm: {
            title: plain("Restore the database?"),
            text: plain(undo),
            confirm: plain("Restore database"),
            deny: plain("Cancel"),
          },
        },
      ],
    },
  ]);
}

/**
 * What the owner is told about a production step. `summary` is fixed words (a phone shows it and Slack reads it as
 * markup); the lines can hold a marker's reason, so they are plain text. The Actions link is built from a checked name.
 */
export function productionNote(summary: string, lines: string[], repository: string | null = null): SlackText {
  const blocks: Block[] = lines.filter((line) => line.trim() !== "").map((line) => section(line));
  const [owner, name] = repository?.split("/") ?? [];

  if (repository && /^[A-Za-z0-9-]{1,39}$/.test(owner ?? "") && /^[A-Za-z0-9._-]{1,100}$/.test(name ?? "")) {
    blocks.push({
      type: "section",
      text: { type: "mrkdwn", text: `<https://github.com/${repository}/actions|Open GitHub Actions>`, verbatim: true },
    });
  }

  return message(summary, blocks);
}

// A send or a follow-up ended while the reviewer sign-in code may still be set; no later check will remove it.
const keptLine = " The reviewer sign-in code is still set on the API; the next send replaces it.";

export type StoreReviewNews =
  | {
      kind: "submitted" | "approved" | "rejected" | "cancelled";
      version: string | null;
      appId: string | null;
      // The check read Apple's state but could not take the reviewer sign-in code out of the app.
      codeLeft?: boolean;
    }
  | { kind: "stopped" | "unreadable"; version: string | null; appId: string | null }
  | { kind: "gave_up" }
  // `codeKept`: the failed send left the reviewer sign-in code set, and the reason had the template's sentence for it.
  | { kind: "failed"; reason: string; codeKept?: boolean }
  // Following a row that was sent already stopped, because its checks could not be started.
  | { kind: "lost_follow"; version: string | null; appId: string | null; lost?: boolean; codeKept?: boolean };

/**
 * What the owner is told about Apple's review. The version and app id come from a checked marker; a reason is
 * untrusted, so it sits in plain text and is cut. The App Store Connect link is built from digits only.
 */
export function storeReviewMessage(news: StoreReviewNews): SlackText {
  if (news.kind === "gave_up") {
    const words =
      "Apple has not finished processing the build after 6 failed hourly checks in a row. Nothing more will be sent for this release; the next release offers Submit again.";

    return productionNote(words, [words]);
  }

  if (news.kind === "failed") {
    // The line is fixed words, so it is never cut with the reason.
    const kept = news.codeKept ? keptLine : "";
    const words = `Sending to Apple failed: ${news.reason.slice(0, 120)}${kept}`;

    return productionNote(words, [words]);
  }

  const what = "version" in news && news.version ? `v${news.version}` : "the new build";
  const link = news.appId
    ? `https://appstoreconnect.apple.com/apps/${news.appId}/distribution`
    : "https://appstoreconnect.apple.com/apps";
  // Fixed words, so the line sits in the same section as the news.
  const left =
    "codeLeft" in news && news.codeLeft
      ? " The reviewer sign-in code could not be removed from the app; it stops working after 10 wrong tries."
      : news.kind === "lost_follow" && news.codeKept
        ? keptLine
        : "";
  const connect = (before: string, after: string): SlackText => ({
    ...message(`${before} App Store Connect${after}${left}`, [
      {
        type: "section",
        text: { type: "mrkdwn", text: `${before} <${link}|App Store Connect>${after}${left}`, verbatim: true },
      },
    ]),
  });

  if (news.kind === "lost_follow") {
    const named = news.version ? ` for v${news.version}` : "";

    // A run that started and never reported is not a start that failed.
    const why = news.lost ? "The check stopped before it reported." : "Couldn't start the check on GitHub for a day.";

    return connect(`Following Apple's review stopped${named}: ${why} Look in`, ".");
  }

  if (news.kind === "submitted") {
    const text = `Apple has ${what} for review.`;

    return message(text, [section(`${text} This usually takes a day or two.`)]);
  }

  if (news.kind === "approved") {
    const text = `Apple approved ${what}. It is going live on the App Store now.${left}`;

    return message(text, [section(text)]);
  }

  if (news.kind === "cancelled") {
    const subject = news.version ? `v${news.version}` : "The new build";

    return connect(`${subject} was taken out of Apple's review in`, ".");
  }

  if (news.kind === "unreadable") {
    return connect("Apple's review state could not be read 6 times in a row. Look in", ".");
  }

  if (news.kind === "stopped") {
    return connect("Still in Apple's review after 14 days. I've stopped checking; look in", ".");
  }

  return connect(
    `Apple rejected ${what}. Apple's reason is in`,
    ". Reply here with what to change and I'll set a goal.",
  );
}

/** Production stopped answering. The summary is fixed words; the app name and reason go in a plain-text line. */
export function uptimeDownMessage(app: string, target: "api" | "web", reason: string): SlackText {
  const words = target === "api" ? "The API" : "The web app";

  return productionNote("Production is down.", [
    `${app} production is down. ${words} has not answered for 2 minutes: ${reason.slice(0, 200)}.`,
  ]);
}

/** Production answers again, after `minutes` minutes. */
export function uptimeUpMessage(app: string, target: "api" | "web", minutes: number): SlackText {
  const words = target === "api" ? "The API" : "The web app";
  const long = Math.max(1, Math.round(minutes));

  return productionNote("Production is back.", [
    `${app} production is back. ${words} answers again after ${long} ${long === 1 ? "minute" : "minutes"}.`,
  ]);
}

/** Text from the logs, made one plain line of at most 200 characters. It is shown as plain text, never as markup. */
function logLine(text: string): string {
  return text
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}

/** New kinds of error in production: up to 5 with their counts, then how many more. The summary is fixed words. */
export function newErrorsMessage(
  app: string,
  kinds: { sample: string; count: number; target: "api" | "web" }[],
  more: number,
): SlackText {
  const lines = [
    `New errors in ${app} production.`,
    ...kinds.map(
      (kind) =>
        `${logLine(kind.sample)} — ${kind.count} ${kind.count === 1 ? "time" : "times"} (${kind.target === "api" ? "API" : "web"})`,
    ),
    ...(more > 0 ? [`and ${more} more ${more === 1 ? "kind" : "kinds"}.`] : []),
  ];

  return productionNote("New errors in production.", lines);
}

/** What the daily usage check says about one metric that has reached a warning level. All of it is the factory's own words. */
export type UsageWarning = {
  words: string;
  percent: number;
  used: string;
  limit: string;
  /** "a day", "a month" or empty. */
  per: string;
  top: { name: string; share: number }[];
  atLimit: string;
  upgrade: string;
  checked: string;
  link: string;
  bills: boolean;
};

/**
 * One message a day with every metric that nears its free limit, then what could not be read. It only suggests: no
 * button, and nothing here changes a plan. App names come from repositories, so they are plain text like the rest.
 */
export function usageMessage(warnings: readonly UsageWarning[], unreadable: readonly string[]): SlackText {
  const lines = warnings.map((one) => {
    const most =
      one.top.length > 0 ? ` Most of it: ${one.top.map((app) => `${app.name} ${app.share}%`).join(", ")}.` : "";

    return [
      one.bills ? "R2 charges past its free amount, so this one can cost money. " : "",
      `${one.words} is at ${one.percent}% of the free limit (${one.used} of ${one.limit}${one.per ? ` ${one.per}` : ""}).`,
      most,
      ` At the limit: ${one.atLimit}.`,
      ` Upgrade: ${one.upgrade} (prices checked ${one.checked}, ${one.link}).`,
    ].join("");
  });

  if (unreadable.length > 0) {
    lines.push(`Could not read: ${unreadable.join(", ")}.`);
  }

  if (warnings.length > 0) {
    lines.push("Nothing has been changed. Tell me if you want to upgrade.");
  }

  return message(
    warnings.length > 0 ? "An app is nearing a free limit." : "Usage could not be fully read.",
    lines.map((line) => section(line.slice(0, sectionMax))),
  );
}

const notices: Record<SlackNotice["status"], { headline: string; more: string }> = {
  goal_finished: { headline: "A goal is finished.", more: "All of its jobs are done." },
  lead_paused: {
    headline: "The lead agent has stopped for today.",
    more: "It has used up its runs for today and starts again at midnight UTC. You can raise the number in Settings.",
  },
  lead_limit: {
    headline: "The lead agent is waiting for its usage limit.",
    more: "Its agent has reached a usage limit. It carries on by itself once the limit resets.",
  },
};

/** Something the owner is only told. */
export function noticeMessage(notice: SlackNotice, origin?: string): SlackText {
  const { headline, more } = notices[notice.status];
  const blocks: Block[] = [section(notice.title ? `${headline}\n${notice.title}` : headline), section(more)];

  if (origin) {
    const path = notice.goalId ? `/goals/${encodeURIComponent(notice.goalId)}` : "/settings";
    blocks.push({
      type: "section",
      text: { type: "mrkdwn", text: `<${origin}${path}|Open in Factory>`, verbatim: true },
    });
  }

  return message(headline, blocks);
}

/** What the app says back. It can hold a title someone else wrote, so it is plain text too. */
export function replyMessage(words: string): SlackText {
  return message(words.split("\n")[0] ?? "", [section(words)]);
}

/** One line in place of a message about a job that is done: what it asked no longer matters. */
export function doneMessage(shown: SlackPending, origin?: string): SlackText {
  const words = `Job${shown.number === null ? "" : ` #${shown.number}`} needed an answer. It is done now.`;
  const link = itemMessage(shown, origin).blocks.filter(
    (block) => block.type === "section" && block.text.type === "mrkdwn",
  );

  return message(words, [section(`${words}\n${shown.title}`), ...link]);
}

/** The message as it was, without its button or what to do about it, and with how it ended. */
export function settledMessage(outcome: string, shown: SlackPending | null = null, origin?: string): SlackText {
  if (!shown) {
    return message(outcome, [section(outcome)]);
  }

  const { blocks } =
    shown.kind === "brief"
      ? briefMessage(shown, origin, true)
      : shown.kind === "look"
        ? lookMessage(shown, origin)
        : shown.kind === "design_failed"
          ? designFailedMessage(shown, origin)
          : shown.kind === "store"
            ? storeOfferMessage(shown)
            : shown.kind === "production"
              ? shown.ref.endsWith(":restore")
                ? restoreOfferMessage(shown)
                : proposalMessage(shown)
              : itemMessage(shown, origin);
  // What to do about it is the last context line, just before the button and the link.
  const hint = blocks.findLastIndex((block) => block.type === "context");

  return message(
    outcome,
    blocks.flatMap((block, index): Block[] =>
      index === hint ? [{ type: "context", elements: [plain(outcome)] }] : block.type === "actions" ? [] : [block],
    ),
  );
}

const releaseTitleMax = 200;

/** The address when it parses and is https; anything else is left out rather than linked or thrown over. */
function httpsAddress(value: string | undefined): string | null {
  try {
    const url = value ? new URL(value) : null;

    return url?.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

/** The web app and the API went out; the phone build waits for the owner's steps, with this app's bundle IDs. */
function phoneSteps(
  waiting: readonly ("app_store_connect_key" | "expo_project")[],
  repository?: string,
  ownId?: string,
): string {
  const [owner, name] = (repository ?? "").split("/");
  const id = ownId ?? (owner && name ? bundleId(owner, name) : null);
  const steps = [
    id
      ? `In App Store Connect, create the app with the bundle ID ${id} for production and ${id}.staging for staging.`
      : "In App Store Connect, create the app with its production and staging bundle IDs.",
    ...(waiting.includes("app_store_connect_key")
      ? ["Add the App Store Connect key in the factory's Settings → Shared by every app."]
      : []),
    ...(waiting.includes("expo_project")
      ? [
          "Create the Expo project: run npx eas-cli init in the repository and put its project ID and Expo account in apps/mobile/app.config.ts.",
        ]
      : []),
    "Run the staging workflow again.",
  ];

  return [
    "Released to staging: the website and the API. The phone build is waiting for these steps:",
    ...steps.map((step, index) => `${index + 1}. ${step}`),
  ].join("\n");
}

/** What a merge to an app repository did on the phone. The title is a commit's, so it is shown as plain text only. */
export function releaseMessage(release: {
  title: string;
  kind: "update" | "build" | "none";
  ok: boolean;
  preview?: string;
  reason?: string;
  noResult?: boolean;
  /** The phone steps still to do; the web app and the API were released. */
  waiting?: readonly ("app_store_connect_key" | "expo_project")[];
  /** The step that failed, the last lines it printed and the job's page. */
  failure?: { step: string; url?: string; lines: readonly string[] };
  /** The app's own bundle ID; without it the ID is worked out from the repository's name. */
  bundleId?: string;
  /** "owner/name", shown beside the title. */
  repository?: string;
  /** With a repository, the commit the message is about, linked. */
  sha?: string;
}): SlackText {
  const fixed = release.noResult
    ? "No staging result for this change. Check the repository's Actions tab. Your phone stays on the last good version."
    : !release.ok && release.waiting?.length
      ? "Released to staging: the website and the API. The phone build is waiting for your steps."
      : !release.ok
        ? "Staging failed. Your phone stays on the last good version."
        : release.kind === "update"
          ? "Update on your phone within minutes."
          : release.kind === "build"
            ? "A new TestFlight build is coming; Apple processing takes a while."
            : "Staging is up to date. Nothing changed on your phone.";
  const reason = release.reason
    ?.replace(/\s+/g, " ")
    .trim()
    .replace(/[.\s]+$/, "");
  // The reason comes from the repository, so it sits in a plain-text block like the title.
  const waiting = !release.noResult && !release.ok && release.waiting?.length ? release.waiting : null;
  const words = waiting
    ? phoneSteps(waiting, release.repository, release.bundleId)
    : !release.noResult && !release.ok && reason
      ? // Some reasons already say what the phone is left on.
        `Staging failed: ${reason}.${/last good version$/.test(reason) ? "" : " Your phone stays on the last good version."}`
      : fixed;
  const title = release.title.replace(/\s+/g, " ").trim();
  const shownTitle = title.length > releaseTitleMax ? `${title.slice(0, releaseTitleMax - 1)}…` : title;
  const blocks: Block[] = [
    section(words),
    section(`${release.repository ? `${release.repository}: ` : ""}${shownTitle}`),
  ];

  if (release.failure) {
    // Text a build printed, so plain like the title.
    blocks.push(section([`Failed step: ${release.failure.step}`, ...release.failure.lines].join("\n")));
  }

  const links: string[] = [];

  const preview = httpsAddress(release.preview);

  if (preview) {
    // A bar would end the link's address early, and the angle brackets would end the markup.
    links.push(`<${preview.replace(/[|<>]/g, (char) => encodeURIComponent(char))}|Preview>`);
  }

  if (release.repository && release.sha && /^[0-9a-f]{7,64}$/.test(release.sha)) {
    links.push(`<https://github.com/${release.repository}/commit/${release.sha}|Commit>`);
  }

  const log = httpsAddress(release.failure?.url);

  if (log) {
    links.push(`<${log.replace(/[|<>]/g, (char) => encodeURIComponent(char))}|Log>`);
  }

  if (links.length) {
    blocks.push({ type: "section", text: { type: "mrkdwn", text: links.join("  "), verbatim: true } });
  }

  // Fixed words only: Slack reads this field as markup.
  return message(fixed, blocks);
}
