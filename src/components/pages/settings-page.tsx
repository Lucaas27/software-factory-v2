"use client";

import { WorkerSettings } from "../worker-settings/worker-settings";
import { ModelsCard } from "../settings/models-card";
import { TokensCard } from "../settings/tokens-card";
import { PageHeader } from "../shell/app-shell";

export function SettingsPage() {
  return (
    <>
      <PageHeader title="Settings" description="Tokens, workers, delivery and how many times a job may be tried." />
      <div className="mb-6 flex flex-col gap-6">
        <TokensCard />
        <ModelsCard />
      </div>
      <div className="legacy-section">
        <WorkerSettings />
      </div>
    </>
  );
}
