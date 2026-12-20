export type DownloadButton = { store: string; text: string; href: string | null };

// Only a plain https address is ever linked, so a mistake in the config cannot make a link that runs code.
const httpsAddress = /^https:\/\/[^\s/]+\S*$/;

export function downloadButtons(links: { appStore: string | null }): DownloadButton[] {
  const href = links.appStore && httpsAddress.test(links.appStore) ? links.appStore : null;

  return [
    {
      store: "App Store",
      text: href ? "Download on the App Store" : "Coming soon on the App Store",
      href,
    },
  ];
}

/**
 * The store page in Apple's answer to a lookup by bundle ID, or null. Apple answers with no result until the app is
 * live, and only a page on apps.apple.com over https is ever used.
 */
export function storeLinkFromLookup(answer: unknown): string | null {
  const first = (answer as { results?: unknown[] } | null)?.results?.[0];
  const url = (first as { trackViewUrl?: unknown } | undefined)?.trackViewUrl;

  if (typeof url !== "string") {
    return null;
  }

  try {
    const parsed = new URL(url);

    return parsed.protocol === "https:" && parsed.hostname === "apps.apple.com" ? url : null;
  } catch {
    return null;
  }
}
