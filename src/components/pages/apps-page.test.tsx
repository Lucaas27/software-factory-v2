import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { AppOverview, CloudflareFacts, Place } from "../../server/app-overview";
import { AppsView } from "./apps-page";

const place = (worker: string, url: string | null, reach: Place["reach"], recorded = false): Place => ({
  worker,
  url,
  recorded,
  reach,
  dashboard: `https://dash.cloudflare.com/?to=/acc1/workers/services/view/${worker}/production`,
});
const answers = { state: "answers", status: 200 } as const;

const app = (extra: Partial<AppOverview> = {}): AppOverview => ({
  id: "r1",
  owner: "acme",
  name: "Streaks",
  slug: "streaks",
  github: "https://github.com/acme/Streaks",
  phone: true,
  bundleIds: { production: "app.acme.streaks", staging: "app.acme.streaks.staging" },
  databases: {
    production: "streaks-production",
    staging: "streaks-staging",
    productionId: "0123abcd-0123",
    dashboard: {
      staging: "https://dash.cloudflare.com/acc1/workers/d1",
      production: "https://dash.cloudflare.com/d1p",
    },
  },
  files: {
    production: "streaks-production-files",
    staging: "streaks-staging-files",
    dashboard: { staging: "https://dash.cloudflare.com/r2s", production: "https://dash.cloudflare.com/r2p" },
  },
  expo: {
    project: "https://expo.dev/accounts/acme/projects/streaks",
    builds: "https://expo.dev/accounts/acme/projects/streaks/builds",
    updates: "https://expo.dev/accounts/acme/projects/streaks/updates",
  },
  phonePreview: "https://streaks-phone-staging.me.workers.dev",
  setup: "done",
  places: {
    staging: {
      api: place("streaks-api-staging", "https://streaks-api-staging.me.workers.dev", answers),
      web: place("streaks-web-staging", "https://streaks-web-staging.me.workers.dev", {
        state: "no_answer",
        status: 404,
      }),
    },
    production: {
      api: place("streaks-api-production", "https://streaks-api-production.me.workers.dev", answers, true),
      web: place("streaks-web-production", "https://streaks-web-production.me.workers.dev", answers, true),
    },
  },
  staging: { lastOkSha: "a".repeat(40), lastOkAt: "2026-12-20T10:00:00.000Z", lastFailedAt: null },
  release: {
    live: { version: "1.2.0", sha: "b".repeat(40), finishedAt: "2026-12-19T10:05:00.000Z" },
    latest: {
      version: "1.3.0",
      state: "failed",
      finishedAt: "2026-12-20T09:00:00.000Z",
      reason: "The migration failed.",
    },
  },
  store: {
    state: "approved",
    version: "1.2.0",
    appId: "123456789",
    link: "https://apps.apple.com/app/id123456789",
    reason: null,
  },
  watching: {
    uptime: { api: { failures: 3, downSince: 1_000, announcedDown: true, checkedAt: 2_000 }, web: null },
    errors: [{ stage: "production", sample: "TypeError: x is undefined", count: 7, lastSeen: 5_000 }],
  },
  ...extra,
});

const none: CloudflareFacts = { account: "acc1", subdomain: "me", problem: null };
const render = (apps: AppOverview[], cloudflare = none) =>
  renderToStaticMarkup(<AppsView data={{ apps, cloudflare }} />);

it("shows each address with whether it answers and a link to it in Cloudflare", () => {
  const html = render([app()]);

  expect(html).toContain("Streaks");
  expect(html).toContain('href="https://github.com/acme/Streaks"');
  expect(html).toContain('href="https://streaks-api-staging.me.workers.dev"');
  expect(html).toContain("Answers");
  expect(html).toContain("No answer (404)");
  expect(html).toContain(
    'href="https://dash.cloudflare.com/?to=/acc1/workers/services/view/streaks-api-staging/production"',
  );
  expect(html).toContain("streaks-api-staging");
});

it("lists an app that is not set up yet, saying so, with no production addresses to show", () => {
  const html = render([
    app({
      setup: "none",
      places: {
        staging: app().places.staging,
        production: {
          api: place("streaks-api-production", null, { state: "unchecked", status: null }),
          web: place("streaks-web-production", null, { state: "unchecked", status: null }),
        },
      },
      staging: { lastOkSha: null, lastOkAt: null, lastFailedAt: null },
      release: { live: null, latest: null },
      store: null,
      watching: { uptime: { api: null, web: null }, errors: [] },
    }),
  ]);

  expect(html).toContain("Not set up yet");
  expect(html).toContain("Not known yet");
  expect(html).not.toContain("Down since");
});

it("shows the identifiers that help to find an app: bundle IDs, database names and ID, the store page", () => {
  const html = render([app()]);

  expect(html).toContain("app.acme.streaks.staging");
  expect(html).toContain("streaks-production");
  expect(html).toContain("0123abcd-0123");
  expect(html).toContain('href="https://apps.apple.com/app/id123456789"');
});

it("shows the live release, a failed latest one with its reason, and the staging commit", () => {
  const html = render([app()]);

  expect(html).toContain("1.2.0");
  expect(html).toContain("1.3.0");
  expect(html).toContain("The migration failed.");
  expect(html).toContain("aaaaaaa");
});

it("shows that the backend is down and what errors were seen, as text", () => {
  const html = render([
    app({
      watching: {
        uptime: { api: { failures: 3, downSince: 1_000, announcedDown: true, checkedAt: 2_000 }, web: null },
        errors: [{ stage: "production", sample: "<b>x</b>", count: 7, lastSeen: 5_000 }],
      },
    }),
  ]);

  expect(html).toContain("Down since");
  expect(html).toContain("&lt;b&gt;x&lt;/b&gt;");
  expect(html).not.toContain("<b>x</b>");
});

it("says why there is no staging address, and still lists the apps, when Cloudflare cannot be read", () => {
  const html = render([app()], { account: null, subdomain: null, problem: "Save the Cloudflare token in Settings." });

  expect(html).toContain("Save the Cloudflare token in Settings.");
  expect(html).toContain("Streaks");
});

it("says so when there are no apps", () => {
  expect(render([])).toContain("No apps yet");
});

it("a web-only app says so and has no App Store or bundle ID lines", () => {
  const html = render([app({ phone: false, store: null, expo: null, phonePreview: null })]);
  // The explanation at the top names the App Store for every app; the card itself must not.
  const inHelp = (render([]).match(/App Store/g) ?? []).length;

  expect(html).toContain("Web only");
  expect((html.match(/App Store/g) ?? []).length).toBe(inHelp);
  expect(html).not.toContain("app.acme.streaks");
  expect(html).toContain("streaks-production");

  const withPhone = render([app()]);
  expect((withPhone.match(/App Store/g) ?? []).length).toBeGreaterThan(inHelp);
  expect(withPhone).toContain("app.acme.streaks");
  expect(withPhone).not.toContain("Web only");
});

it("groups each app's parts under Staging and Production, in that order", () => {
  const html = render([app()]);
  const staging = html.indexOf(">Staging</h3>");
  const production = html.indexOf(">Production</h3>");

  expect(staging).toBeGreaterThan(-1);
  expect(production).toBeGreaterThan(staging);
  expect(html.indexOf("streaks-web-staging")).toBeLessThan(production);
  expect(html.indexOf("streaks-staging-files")).toBeLessThan(production);
  expect(html.indexOf("app.acme.streaks.staging")).toBeLessThan(production);
  expect(html.indexOf("streaks-web-production")).toBeGreaterThan(production);
  expect(html.indexOf("streaks-production-files")).toBeGreaterThan(production);
});

it("lists the D1 database and R2 file storage of each stage, with links to Cloudflare", () => {
  const html = render([app()]);

  expect(html).toContain("streaks-staging-files");
  expect(html).toContain("streaks-production-files");
  expect(html).toContain('href="https://dash.cloudflare.com/r2s"');
  expect(html).toContain('href="https://dash.cloudflare.com/d1p"');
  expect(html).toContain("streaks-staging");
});

it("links the phone app's staging preview and its Expo project, builds and updates", () => {
  const html = render([app()]);

  expect(html).toContain('href="https://streaks-phone-staging.me.workers.dev"');
  expect(html).toContain('href="https://expo.dev/accounts/acme/projects/streaks/builds"');
  expect(html).toContain('href="https://expo.dev/accounts/acme/projects/streaks/updates"');
  expect(html).toContain('href="https://expo.dev/accounts/acme/projects/streaks"');

  const unknown = render([app({ expo: null, phonePreview: null })]);
  expect(unknown).not.toContain("expo.dev");
  expect(unknown).toContain("Expo account");
});

it("explains in plain words what each part is, D1 and R2 included", () => {
  const html = render([app()]);

  expect(html).toContain("What each part is");
  for (const part of ["Web page", "Backend", "Phone app", "Expo", "D1", "R2", "Bundle ID"]) {
    expect(html).toContain(part);
  }
});

it("says production is pending once staging has deployed but production is not set up", () => {
  const pending = render([app({ setup: "none" })]);
  expect(pending).toContain("Production pending");
  expect(pending).not.toContain("Not set up yet");

  const fresh = render([app({ setup: "none", staging: { lastOkSha: null, lastOkAt: null, lastFailedAt: null } })]);
  expect(fresh).toContain("Not set up yet");
});

it("each app can be collapsed, and all of them at once", () => {
  const html = render([app(), app({ id: "r2", name: "Other" })]);

  expect(html.match(/<details[^>]*open/g)?.length).toBeGreaterThanOrEqual(2);
  expect(html).toContain("<summary");
  expect(html).toContain("Collapse all");
});
