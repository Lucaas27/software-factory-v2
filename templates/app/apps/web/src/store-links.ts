// Where people can download the app. A link stays null until the app is live in that store, and the front page says
// "coming soon" meanwhile. Set it to the store page's https address when the app is approved.
// The factory fills in the name. It sits alone on its line and the formatter leaves it, so a long name cannot fail the check.
// biome-ignore format: a long name must stay on one line
export const appName = "{{displayName}}";
export const storeLinks: { appStore: string | null } = { appStore: null };
