import { expect, test } from "vitest";
import { type AppOverviewDeps, appOverview } from "../src/server/app-overview.ts";
import type { AppProduction, ProductionRelease } from "../src/storage/app-production.ts";

const app = {
  id: "r1",
  owner: "acme",
  name: "Streaks",
  defaultBranch: "main",
  releasedSha: null,
  lastOkSha: "a".repeat(40),
  lastOkAt: "2026-12-20T10:00:00.000Z",
  lastFailedAt: null,
};

const notSetUp: AppProduction = {
  setupState: "none",
  setupSha: null,
  setupStartedAt: null,
  setupAfter: 0,
  apiUrl: null,
  webUrl: null,
  databaseId: null,
};
const live: AppProduction = {
  ...notSetUp,
  setupState: "done",
  apiUrl: "https://streaks-api-production.me.workers.dev",
  webUrl: "https://streaks-web-production.me.workers.dev",
  databaseId: "0123abcd-0123-0123-0123-0123456789ab",
};
const release = (extra: Partial<ProductionRelease> = {}): ProductionRelease =>
  ({
    id: "rel1",
    repositoryId: "r1",
    goalId: "g1",
    sha: "b".repeat(40),
    version: "1.2.0",
    notes: "",
    databaseChange: "none",
    state: "released",
    proposedAt: "2026-12-19T10:00:00.000Z",
    tappedAt: null,
    finishedAt: "2026-12-19T10:05:00.000Z",
    kind: "update",
    deployed: true,
    bookmark: null,
    bookmarkAt: null,
    reason: null,
    restoreState: "none",
    restoreStartedAt: null,
    restoreAfter: 0,
    ...extra,
  }) as ProductionRelease;

function deps(extra: Partial<AppOverviewDeps> = {}): AppOverviewDeps & { asked: string[] } {
  const asked: string[] = [];

  return {
    asked,
    apps: () => [app],
    production: () => notSetUp,
    lastReleased: () => null,
    latestRelease: () => null,
    uptime: () => null,
    errorKinds: () => [],
    submission: () => null,
    cloudflare: { facts: async () => ({ account: "acc1", subdomain: "me" }) },
    reach: async (url) => {
      asked.push(url);
      return { state: "answers", status: 200 };
    },
    ...extra,
  };
}

test("an approved app that is not set up yet is listed, with the names and addresses its stages will have", async () => {
  const { apps, cloudflare } = await appOverview(deps());
  const [one] = apps;

  expect(cloudflare).toEqual({ account: "acc1", subdomain: "me", problem: null });
  expect(one).toMatchObject({
    id: "r1",
    owner: "acme",
    name: "Streaks",
    slug: "streaks",
    github: "https://github.com/acme/Streaks",
    setup: "none",
    bundleIds: { production: "app.acme.streaks", staging: "app.acme.streaks.staging" },
    databases: { production: "streaks-production", staging: "streaks-staging", productionId: null },
  });
  expect(one?.places.staging.api).toMatchObject({
    worker: "streaks-api-staging",
    url: "https://streaks-api-staging.me.workers.dev",
    reach: { state: "answers", status: 200 },
    dashboard: "https://dash.cloudflare.com/?to=/acc1/workers/services/view/streaks-api-staging/production",
  });
  expect(one?.places.staging.web.url).toBe("https://streaks-web-staging.me.workers.dev");
});

test("production is not asked about before it is set up, and its addresses are unknown", async () => {
  const d = deps();
  const { apps } = await appOverview(d);

  expect(apps[0]?.places.production.api).toMatchObject({ url: null, reach: { state: "unchecked", status: null } });
  expect(d.asked.some((url) => url.includes("production"))).toBe(false);
});

test("once set up, production uses the addresses the setup reported and the live release is shown", async () => {
  const d = deps({ production: () => live, lastReleased: () => release(), latestRelease: () => release() });
  const { apps } = await appOverview(d);
  const [one] = apps;

  expect(one?.places.production.api).toMatchObject({
    url: "https://streaks-api-production.me.workers.dev",
    recorded: true,
    reach: { state: "answers" },
  });
  expect(one?.databases.productionId).toBe("0123abcd-0123-0123-0123-0123456789ab");
  expect(one?.release.live).toMatchObject({ version: "1.2.0", sha: "b".repeat(40) });
  expect(d.asked).toContain("https://streaks-api-production.me.workers.dev/health");
  expect(d.asked).toContain("https://streaks-web-production.me.workers.dev/");
});

test("a failed release is the latest, with its reason, while the live one stays what is running", async () => {
  const failed = release({ id: "rel2", version: "1.3.0", state: "failed", reason: "The migration failed." });
  const { apps } = await appOverview(
    deps({ production: () => live, lastReleased: () => release(), latestRelease: () => failed }),
  );

  expect(apps[0]?.release.live?.version).toBe("1.2.0");
  expect(apps[0]?.release.latest).toMatchObject({ version: "1.3.0", state: "failed", reason: "The migration failed." });
});

test("without a Cloudflare token the apps are still listed and the page says why staging has no address", async () => {
  const { apps, cloudflare } = await appOverview(deps({ cloudflare: null }));

  expect(cloudflare.problem).toContain("Cloudflare token");
  expect(apps[0]?.places.staging.api).toMatchObject({ url: null, dashboard: null, reach: { state: "unchecked" } });
});

test("a Cloudflare refusal is reported in plain words and does not hide the apps", async () => {
  const refused = {
    facts: async () => {
      throw new Error("Cloudflare refused the token's request (status 403).");
    },
  };
  const { apps, cloudflare } = await appOverview(deps({ cloudflare: refused }));

  expect(apps).toHaveLength(1);
  expect(cloudflare.problem).toBe("Cloudflare refused the token's request (status 403).");
});

test("only workers.dev addresses are ever asked, whatever a marker said", async () => {
  const strange: AppProduction = { ...live, apiUrl: "https://internal.example.com", webUrl: "https://10.0.0.1" };
  const d = deps({ production: () => strange });
  const { apps } = await appOverview(d);

  expect(apps[0]?.places.production.api).toMatchObject({
    url: "https://internal.example.com",
    reach: { state: "unchecked" },
  });
  expect(d.asked.every((url) => new URL(url).hostname.endsWith(".workers.dev"))).toBe(true);
});

test("one address that cannot be reached does not stop the rest", async () => {
  const d = deps({
    reach: async (url) => {
      if (url.includes("api-staging")) throw new Error("boom");
      return { state: "answers", status: 200 };
    },
  });
  const { apps } = await appOverview(d);

  expect(apps[0]?.places.staging.api.reach).toEqual({ state: "no_answer", status: null });
  expect(apps[0]?.places.staging.web.reach.state).toBe("answers");
});

test("the App Store state shows a link only for a numeric app ID", async () => {
  const row = { state: "approved", version: "1.0.0", appId: "123456789", reason: null };
  const odd = { ...row, appId: "12/../x" };

  expect((await appOverview(deps({ submission: () => row }))).apps[0]?.store).toEqual({
    state: "approved",
    version: "1.0.0",
    appId: "123456789",
    link: "https://apps.apple.com/app/id123456789",
    reason: null,
  });
  expect((await appOverview(deps({ submission: () => odd }))).apps[0]?.store?.link).toBeNull();
  expect((await appOverview(deps())).apps[0]?.store).toBeNull();
});

test("what the watchers know is carried along: uptime, and the error kinds of both stages", async () => {
  const d = deps({
    uptime: (_id, target) =>
      target === "api" ? { failures: 2, downSince: 1_000, announcedDown: true, checkedAt: 2_000 } : null,
    errorKinds: (_id, stage) =>
      stage === "production"
        ? [{ fingerprint: "f1", sample: "TypeError: x", count: 3, firstSeen: 1, lastSeen: 2, announced: true }]
        : [],
  });
  const { apps } = await appOverview(d);

  expect(apps[0]?.watching.uptime.api).toMatchObject({ failures: 2, announcedDown: true });
  expect(apps[0]?.watching.uptime.web).toBeNull();
  expect(apps[0]?.watching.errors).toEqual([{ stage: "production", sample: "TypeError: x", count: 3, lastSeen: 2 }]);
});

test("a web-only app is marked, and never has a store state even when one was stored", async () => {
  const stored = { state: "approved", version: "1.0.0", appId: "123", reason: null };
  const found = await appOverview(
    deps({
      apps: () => [{ ...app, phone: false }],
      submission: () => stored as never,
    }),
  );

  expect(found.apps[0]).toMatchObject({ phone: false, store: null });
  expect((await appOverview(deps())).apps[0]).toMatchObject({ phone: true });
});

test("the bundle IDs are the app's own when its config names them, and worked out from the name otherwise", async () => {
  const named = await appOverview(deps({ config: async () => 'const bundleId = "co.uk.streaks";\n' }));
  expect(named.apps[0]?.bundleIds).toEqual({ production: "co.uk.streaks", staging: "co.uk.streaks.staging" });

  const unread = await appOverview(
    deps({
      config: async () => {
        throw new Error("GitHub down");
      },
    }),
  );
  expect(unread.apps[0]?.bundleIds).toEqual({ production: "app.acme.streaks", staging: "app.acme.streaks.staging" });
});

test("the Expo links come from the Expo account the app's config names, and are missing without one", async () => {
  const named = await appOverview(deps({ config: async () => 'const expoOwner = "acme-co";\n' }));
  expect(named.apps[0]?.expo).toEqual({
    project: "https://expo.dev/accounts/acme-co/projects/streaks",
    builds: "https://expo.dev/accounts/acme-co/projects/streaks/builds",
    updates: "https://expo.dev/accounts/acme-co/projects/streaks/updates",
  });

  expect((await appOverview(deps())).apps[0]?.expo).toBeNull();
  expect(
    (await appOverview(deps({ config: async () => 'const expoOwner = "{{expoOwner}}";\n' }))).apps[0]?.expo,
  ).toBeNull();
  const webOnly = await appOverview(
    deps({ apps: () => [{ ...app, phone: false }], config: async () => 'const expoOwner = "acme";\n' }),
  );
  expect(webOnly.apps[0]?.expo).toBeNull();
});

test("the phone app's staging preview is the address staging reported, only when it is a workers.dev one", async () => {
  const preview = "https://streaks-phone-staging.me.workers.dev";
  expect((await appOverview(deps({ stagingLinks: () => ({ phone: preview }) }))).apps[0]?.phonePreview).toBe(preview);
  expect(
    (await appOverview(deps({ stagingLinks: () => ({ phone: "javascript:alert(1)" }) }))).apps[0]?.phonePreview,
  ).toBeNull();
  expect((await appOverview(deps())).apps[0]?.phonePreview).toBeNull();
});

test("each stage's database and file storage are named, with links to them in Cloudflare", async () => {
  const { apps } = await appOverview(deps({ production: () => live }));

  expect(apps[0]?.files).toEqual({
    staging: "streaks-staging-files",
    production: "streaks-production-files",
    dashboard: {
      staging: "https://dash.cloudflare.com/acc1/r2/default/buckets/streaks-staging-files",
      production: "https://dash.cloudflare.com/acc1/r2/default/buckets/streaks-production-files",
    },
  });
  expect(apps[0]?.databases.dashboard).toEqual({
    staging: "https://dash.cloudflare.com/acc1/workers/d1",
    production: "https://dash.cloudflare.com/acc1/workers/d1/databases/0123abcd-0123-0123-0123-0123456789ab",
  });

  const noToken = await appOverview(deps({ cloudflare: null }));
  expect(noToken.apps[0]?.files.dashboard).toEqual({ staging: null, production: null });
  expect(noToken.apps[0]?.databases.dashboard).toEqual({ staging: null, production: null });
});
