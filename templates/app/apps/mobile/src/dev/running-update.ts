// What the developer screen says about the JavaScript the phone is running, and the "Get latest update" steps.
// The phone checks for an update when it starts but only uses it from the next start; this shows which one it is on
// and gets the newest without closing the app twice.

export type RunningInfo = {
  enabled: boolean;
  isEmbeddedLaunch: boolean;
  updateId: string | null;
  createdAt: Date | null;
  channel: string | null;
  runtimeVersion: string | null;
};

export function runningLines(info: RunningInfo, formatDate: (date: Date) => string): string[] {
  if (!info.enabled) return ["Updates are off here (local dev server or web)."];
  const lines = [
    info.isEmbeddedLaunch || !info.updateId
      ? "Running: built-in version"
      : `Running: update ${info.updateId.slice(0, 8)}`,
  ];
  if (info.createdAt) lines.push(`Published: ${formatDate(info.createdAt)}`);
  if (info.channel) lines.push(`Channel: ${info.channel}`);
  if (info.runtimeVersion) lines.push(`Runtime: ${info.runtimeVersion.slice(0, 8)}`);
  return lines;
}

/** The part of expo-updates the button uses. */
export type UpdatesApi = {
  checkForUpdateAsync(): Promise<{ isAvailable: boolean }>;
  fetchUpdateAsync(): Promise<unknown>;
  reloadAsync(): Promise<void>;
};

// A newer update on the server is downloaded and the app restarts on it. An update the phone already downloaded at
// launch is also newer than the running one, so the restart picks that up too.
export async function getLatestUpdate(api: UpdatesApi): Promise<string> {
  try {
    const check = await api.checkForUpdateAsync();
    if (!check.isAvailable) return "You have the latest update.";
    await api.fetchUpdateAsync();
    await api.reloadAsync();
    return "Restarting with the latest update…";
  } catch (error) {
    return `Could not get the update: ${error instanceof Error ? error.message : String(error)}`;
  }
}
