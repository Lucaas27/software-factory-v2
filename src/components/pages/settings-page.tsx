"use client";

import { WorkerSettings } from "../worker-settings/worker-settings";
import { PageHeader } from "../shell/app-shell";

export function SettingsPage() {
  return (
    <>
      <PageHeader title="Settings" description="Workers, delivery and how many times a job may be tried." />
      <div className="legacy-section">
        <WorkerSettings />
      </div>
    </>
  );
}
