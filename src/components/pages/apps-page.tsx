"use client";

import { ChevronRight, ExternalLink, RefreshCw } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import type { AppOverview, Place } from "../../server/app-overview";
import { type AppsData, listApps } from "../dashboard/api";
import { PageHeader } from "../shell/app-shell";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "../ui/card";

const short = (sha: string) => sha.slice(0, 7);
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : null);

function Reach({ place }: { place: Place }) {
  const { state, status } = place.reach;

  if (state === "answers") {
    return <Badge tone="success">Answers</Badge>;
  }

  if (state === "no_answer") {
    return <Badge tone="danger">{status === null ? "No answer" : `No answer (${status})`}</Badge>;
  }

  return <Badge>Not checked</Badge>;
}

function Address({ place }: { place: Place }) {
  return (
    <div className="flex flex-col gap-1">
      {place.url ? (
        <a href={place.url} className="break-all text-primary" target="_blank" rel="noreferrer">
          {place.url}
        </a>
      ) : (
        <span className="text-muted-foreground">Not known yet</span>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Reach place={place} />
        <span className="break-all font-mono text-xs text-muted-foreground">{place.worker}</span>
        {place.dashboard && (
          <a
            href={place.dashboard}
            className="inline-flex items-center gap-1 text-xs text-primary"
            target="_blank"
            rel="noreferrer"
          >
            Cloudflare <ExternalLink aria-hidden className="size-3" />
          </a>
        )}
      </div>
    </div>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid gap-1 border-t border-border py-2 text-sm first:border-t-0 sm:grid-cols-[10rem_1fr]">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="m-0 min-w-0 break-words">{children}</dd>
    </div>
  );
}

function Link({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a href={href} className="inline-flex items-center gap-1 text-primary" target="_blank" rel="noreferrer">
      {children} <ExternalLink aria-hidden className="size-3" />
    </a>
  );
}

/** A Cloudflare resource by its name, with a link to it when the account is known. */
function Resource({ name, dashboard }: { name: string; dashboard: string | null }) {
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <span className="break-all font-mono text-xs">{name}</span>
      {dashboard && (
        <span className="text-xs">
          <Link href={dashboard}>Cloudflare</Link>
        </span>
      )}
    </span>
  );
}

function setupBadge(app: AppOverview) {
  if (app.setup === "done") return <Badge tone="success">In production</Badge>;
  if (app.setup === "starting") return <Badge tone="info">Setting up</Badge>;
  if (app.setup === "failed") return <Badge tone="danger">Setup failed</Badge>;
  // Staging works; production is the step still to come.
  if (app.staging.lastOkSha) return <Badge tone="info">Production pending</Badge>;
  return <Badge tone="warning">Not set up yet</Badge>;
}

function Uptime({ app, target }: { app: AppOverview; target: "api" | "web" }) {
  const found = app.watching.uptime[target];

  if (!found) return <span className="text-muted-foreground">Not watched yet</span>;
  if (found.announcedDown) {
    return <Badge tone="danger">Down since {new Date(found.downSince ?? found.checkedAt).toLocaleString()}</Badge>;
  }

  return found.failures > 0 ? (
    <Badge tone="warning">{found.failures} failed check</Badge>
  ) : (
    <Badge tone="success">Up</Badge>
  );
}

function Stage({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-1">
      <h3 className="m-0 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{title}</h3>
      <dl className="m-0">{children}</dl>
    </section>
  );
}

const noExpo = <span className="text-muted-foreground">Expo account not in the app's config yet</span>;

function StagingPart({ app }: { app: AppOverview }) {
  const { staging } = app.places;

  return (
    <Stage title="Staging">
      <Row label="Web page">
        <Address place={staging.web} />
      </Row>
      <Row label="Backend">
        <Address place={staging.api} />
      </Row>
      {app.phone && (
        <Row label="Phone app">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            {app.phonePreview ? (
              <Link href={app.phonePreview}>Try it in the browser</Link>
            ) : (
              <span className="text-muted-foreground">No browser preview yet</span>
            )}
            {app.expo ? <Link href={app.expo.builds}>Expo builds</Link> : noExpo}
          </div>
        </Row>
      )}
      <Row label="Database (D1)">
        <Resource name={app.databases.staging} dashboard={app.databases.dashboard.staging} />
      </Row>
      <Row label="Files (R2)">
        <Resource name={app.files.staging} dashboard={app.files.dashboard.staging} />
      </Row>
      {app.phone && (
        <Row label="Bundle ID">
          <span className="break-all font-mono text-xs">{app.bundleIds.staging}</span>
        </Row>
      )}
      <Row label="Last deploy">
        {app.staging.lastOkSha ? (
          <>
            Last good deploy <span className="font-mono">{short(app.staging.lastOkSha)}</span>
            {app.staging.lastOkAt && `, ${when(app.staging.lastOkAt)}`}
          </>
        ) : (
          "No deploy yet"
        )}
        {app.staging.lastFailedAt && <>. Last failure {when(app.staging.lastFailedAt)}</>}
      </Row>
    </Stage>
  );
}

function ProductionPart({ app }: { app: AppOverview }) {
  const { production } = app.places;

  return (
    <Stage title="Production">
      <Row label="Web page">
        <Address place={production.web} />
      </Row>
      <Row label="Backend">
        <Address place={production.api} />
      </Row>
      {app.phone && (
        <Row label="Phone app">
          {app.expo ? (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <Link href={app.expo.project}>Expo project</Link>
              <Link href={app.expo.updates}>Expo updates</Link>
            </div>
          ) : (
            noExpo
          )}
        </Row>
      )}
      <Row label="Database (D1)">
        <Resource name={app.databases.production} dashboard={app.databases.dashboard.production} />
        {app.databases.productionId && (
          <span className="block break-all font-mono text-xs text-muted-foreground">{app.databases.productionId}</span>
        )}
      </Row>
      <Row label="Files (R2)">
        <Resource name={app.files.production} dashboard={app.files.dashboard.production} />
      </Row>
      {app.phone && (
        <Row label="Bundle ID">
          <span className="break-all font-mono text-xs">{app.bundleIds.production}</span>
        </Row>
      )}
      <Row label="Release">
        {app.release.live ? (
          <>
            Live: {app.release.live.version} (<span className="font-mono">{short(app.release.live.sha)}</span>
            {app.release.live.finishedAt && `, ${when(app.release.live.finishedAt)}`})
          </>
        ) : (
          "Nothing released yet"
        )}
        {app.release.latest && app.release.latest.version !== app.release.live?.version && (
          <>
            . Latest: {app.release.latest.version}, {app.release.latest.state.replace("_", " ")}
            {app.release.latest.reason && ` (${app.release.latest.reason})`}
          </>
        )}
      </Row>
      <Row label="Watch">
        Backend <Uptime app={app} target="api" /> · Web page <Uptime app={app} target="web" />
        {app.watching.errors.length > 0 && (
          <ul className="m-0 mt-2 list-none p-0 text-xs">
            {app.watching.errors.map((error) => (
              <li key={`${error.stage}-${error.sample}`} className="break-words">
                <Badge tone={error.stage === "production" ? "danger" : "default"}>{error.stage}</Badge> {error.count}×{" "}
                <span className="font-mono">{error.sample}</span>
              </li>
            ))}
          </ul>
        )}
      </Row>
      {app.phone && (
        <Row label="App Store">
          {app.store ? (
            <>
              {app.store.state.replace("_", " ")}
              {app.store.version && `, version ${app.store.version}`}
              {app.store.link && (
                <>
                  {" "}
                  <a href={app.store.link} className="text-primary" target="_blank" rel="noreferrer">
                    Store page
                  </a>
                </>
              )}
              {app.store.reason && ` (${app.store.reason})`}
            </>
          ) : (
            "Not submitted"
          )}
        </Row>
      )}
    </Stage>
  );
}

function AppCard({ app, open }: { app: AppOverview; open: boolean }) {
  return (
    <Card>
      <details open={open} className="group">
        <summary className="cursor-pointer list-none">
          <CardHeader>
            <CardTitle className="flex flex-wrap items-center gap-2">
              <ChevronRight aria-hidden className="size-4 transition-transform group-open:rotate-90" />
              {app.name} {setupBadge(app)}
              {!app.phone && <Badge>Web only</Badge>}
            </CardTitle>
            <p className="m-0 text-xs text-muted-foreground">
              <a href={app.github} className="text-primary" target="_blank" rel="noreferrer">
                {app.owner}/{app.name}
              </a>{" "}
              · short name <span className="font-mono">{app.slug}</span>
            </p>
          </CardHeader>
        </summary>
        <CardContent className="flex flex-col gap-4">
          <StagingPart app={app} />
          <ProductionPart app={app} />
        </CardContent>
      </details>
    </Card>
  );
}

const parts: [string, string][] = [
  ["Staging", "A private copy of the app for trying changes. Every merged change goes here first."],
  ["Production", "The real app that people use. A change reaches it only when you release it."],
  ["Web page", "The website people open in a browser. It runs on Cloudflare."],
  ["Backend", "The server part the web page and phone app talk to, to save and fetch data. It runs on Cloudflare."],
  [
    "Phone app",
    "The iPhone app. On staging you can also try it in a browser. It goes to testers through TestFlight and to people through the App Store.",
  ],
  [
    "Expo",
    "The service that builds the phone app and sends small updates to phones that already have it. Builds and updates are listed there.",
  ],
  [
    "Database (D1)",
    "Cloudflare's database. It keeps the app's data: accounts, lists, anything saved. Each stage has its own.",
  ],
  ["Files (R2)", "Cloudflare's file storage. It keeps uploads such as photos. Each stage has its own."],
  ["Bundle ID", "The app's name with Apple. Staging and production have different ones, so both fit on one phone."],
  ["Watch", "The factory checks the production web page and backend every minute and reports errors it sees."],
  ["App Store", "Where Apple lists the app, and how far its review has got."],
  ["Answers", "The address replied just now. No answer means it did not, or replied with an error."],
];

function Help() {
  return (
    <details className="rounded-md border border-border bg-card p-3 text-sm">
      <summary className="cursor-pointer font-medium">What each part is</summary>
      <dl className="m-0 mt-2 grid gap-x-4 gap-y-1 sm:grid-cols-[9rem_1fr]">
        {parts.map(([name, meaning]) => (
          <div key={name} className="contents">
            <dt className="font-medium">{name}</dt>
            <dd className="m-0 text-muted-foreground">{meaning}</dd>
          </div>
        ))}
      </dl>
    </details>
  );
}

/** The apps and what is known about each. Takes its data, so it can be shown without asking the factory. */
export function AppsView({ data }: { data: AppsData }) {
  const [open, setOpen] = useState(true);
  // A new key makes every card take the shared state again, whatever was opened or closed by hand.
  const [round, setRound] = useState(0);
  const toggle = () => {
    setOpen(!open);
    setRound(round + 1);
  };

  return (
    <div className="flex flex-col gap-4">
      {data.cloudflare.problem && (
        <p role="status" className="m-0 rounded-md border border-warning/50 bg-card p-3 text-sm">
          {data.cloudflare.problem}
        </p>
      )}
      <Help />
      {data.apps.length === 0 && (
        <p className="m-0 text-sm text-muted-foreground">
          No apps yet. An app appears here once a new product is approved.
        </p>
      )}
      {data.apps.length > 0 && (
        <div>
          <Button size="sm" variant="outline" onClick={toggle}>
            {open ? "Collapse all" : "Expand all"}
          </Button>
        </div>
      )}
      {data.apps.map((app) => (
        <AppCard key={`${app.id}-${round}`} app={app} open={open} />
      ))}
    </div>
  );
}

export function AppsPage() {
  const [data, setData] = useState<AppsData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => {
    setBusy(true);
    setError(null);
    listApps()
      .then(setData, () => setError("The apps could not be loaded."))
      .finally(() => setBusy(false));
  }, []);

  useEffect(load, [load]);

  return (
    <>
      <PageHeader
        title="Apps"
        description="Where each app lives, whether it answers now, and what the factory knows about it."
        actions={
          <Button size="sm" variant="outline" disabled={busy} onClick={load}>
            <RefreshCw aria-hidden /> Check again
          </Button>
        }
      />
      {error && (
        <p role="alert" className="m-0 text-sm text-danger">
          {error}
        </p>
      )}
      {!data && !error && <p className="m-0 text-sm text-muted-foreground">Checking the apps…</p>}
      {data && <AppsView data={data} />}
    </>
  );
}
