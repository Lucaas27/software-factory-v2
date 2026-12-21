// An app's bundle ID is first worked out from its owner and name, but the owner may register another with Apple and
// change it in the app's config. Where the factory shows it, it reads the config's own line.

export const appConfigPath = "apps/mobile/app.config.ts";

// The template writes it alone on one line. Only letters, digits, dots and dashes pass, so it is safe in Slack text.
const line = /^const bundleId = "([A-Za-z][A-Za-z0-9-]*(?:\.[A-Za-z0-9-]+)+)";$/m;

/** The bundle ID an app's config names, or null when it names none the factory can read. */
export function configBundleId(config: string): string | null {
  return line.exec(config)?.[1] ?? null;
}
