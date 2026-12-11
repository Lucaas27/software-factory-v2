"use client";

import { AgentsCard } from "../settings/agents-card";
import { ModelsCard } from "../settings/models-card";
import { StorageCard } from "../settings/storage-card";
import { TokensCard } from "../settings/tokens-card";
import { PageHeader } from "../shell/app-shell";
import { WorkerSettings } from "../worker-settings/worker-settings";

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
