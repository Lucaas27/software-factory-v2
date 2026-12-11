"use client";

import { WorkerSettings } from "../worker-settings/worker-settings";
import { ModelsCard } from "../settings/models-card";
import { TokensCard } from "../settings/tokens-card";
import { StorageCard } from "../settings/storage-card";
import { AgentsCard } from "../settings/agents-card";
import { PageHeader } from "../shell/app-shell";

export function SettingsPage({ builtInWorker = false }: { builtInWorker?: boolean }) {
  return (
    <>
      <PageHeader title="Settings" description="Tokens, default models, delivery and how many jobs run at once." />
      <div className="flex flex-col gap-6">
        <AgentsCard />
        <TokensCard />
        <ModelsCard />
        <WorkerSettings showWorkers={!builtInWorker} />
        <StorageCard />
      </div>
    </>
  );
}
