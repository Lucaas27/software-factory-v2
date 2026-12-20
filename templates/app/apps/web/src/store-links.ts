// The factory fills in the name and the bundle ID. Each sits alone on its line and the formatter leaves it, so a long
// name cannot fail the check.
// biome-ignore format: a long name must stay on one line
export const appName = "{{displayName}}";
// biome-ignore format: a long name must stay on one line
export const bundleId = "{{bundleId}}";

// The front page finds the App Store link itself: it asks Apple for the app by its bundle ID, and until the app is live
// it says "coming soon". Set `appStore` to the store page's https address only if that lookup cannot find the app,
// for example when it is on sale in one country only.
export const storeLinks: { appStore: string | null } = { appStore: null };
