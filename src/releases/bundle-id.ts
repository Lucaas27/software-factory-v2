// An app's bundle ID is first worked out from its owner and name, but the owner may register another with Apple and
// change it in the app's config. Where the factory shows it, it reads the config's own line.

export const appConfigPath = "apps/mobile/app.config.ts";

// The template writes it alone on one line. Only letters, digits, dots and dashes pass, so it is safe in Slack text.
const line = /^const bundleId = "([A-Za-z][A-Za-z0-9-]*(?:\.[A-Za-z0-9-]+)+)";$/m;

/** The bundle ID an app's config names, or null when it names none the factory can read. */
export function configBundleId(config: string): string | null {
  return line.exec(config)?.[1] ?? null;
}

// Expo account names are letters, digits, dashes and underscores; anything else, the placeholder included, is none.
const ownerLine = /^const expoOwner = "([A-Za-z0-9][A-Za-z0-9_-]{0,63})";$/m;

/** The Expo account an app's config names, or null when it names none the factory can read. */
export function configExpoOwner(config: string): string | null {
  return ownerLine.exec(config)?.[1] ?? null;
}
