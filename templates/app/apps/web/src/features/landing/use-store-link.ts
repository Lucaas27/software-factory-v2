import { useEffect, useState } from "react";
import { storeLinkFromLookup } from "./landing.logic";

/**
 * The App Store page of the app. A link set by hand wins. Otherwise the page asks Apple for the app by its bundle ID
 * in one storefront (a country). Apple knows nothing of it until it is live there, so the page says "coming soon" until then and needs no change when it is.
 */
export function useStoreLink(
  bundleId: string,
  setByHand: string | null,
  country: string,
  fetcher: typeof fetch = fetch,
): string | null {
  const [found, setFound] = useState<string | null>(null);

  useEffect(() => {
    if (setByHand) {
      return;
    }

    let current = true;

    fetcher(
      `https://itunes.apple.com/lookup?bundleId=${encodeURIComponent(bundleId)}&country=${encodeURIComponent(country)}`,
    )
      .then((response) => response.json())
      .then((answer) => {
        if (current) setFound(storeLinkFromLookup(answer));
      })
      .catch(() => {});

    return () => {
      current = false;
    };
  }, [bundleId, setByHand, country, fetcher]);

  return setByHand ?? found;
}
