"use client";

import { ExternalLink, RefreshCw } from "lucide-react";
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

function setupBadge(app: AppOverview) {
  if (app.setup === "done") return <Badge tone="success">In production</Badge>;
  if (app.setup === "starting") return <Badge tone="info">Setting up</Badge>;
  if (app.setup === "failed") return <Badge tone="danger">Setup failed</Badge>;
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

function AppCard({ app }: { app: AppOverview }) {
  const { staging, production } = app.places;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2">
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
      <CardContent>
        <dl className="m-0">
          <Row label="Web page, staging">
            <Address place={staging.web} />
          </Row>
          <Row label="Web page, production">
            <Address place={production.web} />
          </Row>
          <Row label="Backend, staging">
            <Address place={staging.api} />
          </Row>
          <Row label="Backend, production">
            <Address place={production.api} />
          </Row>
          <Row label="Staging">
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
          <Row label="Production release">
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
          <Row label="Production watch">
            Backend <Uptime app={app} target="api" /> · Web page <Uptime app={app} target="web" />
            {app.watching.errors.length > 0 && (
              <ul className="m-0 mt-2 list-none p-0 text-xs">
                {app.watching.errors.map((error) => (
                  <li key={`${error.stage}-${error.sample}`} className="break-words">
                    <Badge tone={error.stage === "production" ? "danger" : "default"}>{error.stage}</Badge>{" "}
                    {error.count}× <span className="font-mono">{error.sample}</span>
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
          <Row label="Identifiers">
            <span className="font-mono text-xs">
              {app.phone && (
                <>
                  {app.bundleIds.production} · {app.bundleIds.staging}
                  <br />
                </>
              )}
              D1 {app.databases.production}
              {app.databases.productionId && ` (${app.databases.productionId})`} · {app.databases.staging}
            </span>
          </Row>
        </dl>
      </CardContent>
    </Card>
  );
}

/** The apps and what is known about each. Takes its data, so it can be shown without asking the factory. */
export function AppsView({ data }: { data: AppsData }) {
  return (
    <div className="flex flex-col gap-4">
      {data.cloudflare.problem && (
        <p role="status" className="m-0 rounded-md border border-warning/50 bg-card p-3 text-sm">
          {data.cloudflare.problem}
        </p>
      )}
      {data.apps.length === 0 && (
        <p className="m-0 text-sm text-muted-foreground">
          No apps yet. An app appears here once a new product is approved.
        </p>
      )}
      {data.apps.map((app) => (
        <AppCard key={app.id} app={app} />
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
