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
