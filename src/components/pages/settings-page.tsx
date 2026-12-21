"use client";

import { LeadCard } from "../lead/lead-settings";
import { AgentsCard } from "../settings/agents-card";
import { ConnectionsCard } from "../settings/connections-card";
import { GitIdentityCard } from "../settings/git-identity-card";
import { ModelsCard } from "../settings/models-card";
import { SlackCard } from "../settings/slack-card";
import { StorageCard } from "../settings/storage-card";
import { ReviewContactCard, TokensCard } from "../settings/tokens-card";
import { PageHeader } from "../shell/app-shell";
import { ExecutionSettings } from "../worker-settings/execution-settings";

export function SettingsPage() {
  return (
    <>
      <PageHeader title="Settings" description="Tokens, default models, delivery and how many jobs run at once." />
      <div className="flex flex-col gap-6">
        <AgentsCard />
        <TokensCard />
        <ConnectionsCard />
        <ReviewContactCard />
        <ModelsCard />
        <GitIdentityCard />
        <ExecutionSettings />
        <LeadCard />
        <SlackCard />
        <StorageCard />
      </div>
    </>
  );
}
