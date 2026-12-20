import type { Reach } from "./app-overview.ts";

const timeoutMs = 4_000;
const ttlMs = 30_000;

/**
 * Asks an address once and says whether it answers. An answer is a 2xx. The body is never read, a redirect is not
 * followed, and one address is asked at most once in a short while, however often the page is opened.
 */
export function reachChecker(
  options: { fetcher?: typeof fetch; now?: () => number; ttlMs?: number } = {},
): (url: string) => Promise<Reach> {
  const fetcher = options.fetcher ?? fetch;
  const now = options.now ?? Date.now;
  const keep = options.ttlMs ?? ttlMs;
  const known = new Map<string, { at: number; reach: Reach }>();

  return async (url) => {
    const before = known.get(url);

    if (before && now() - before.at < keep) {
      return before.reach;
    }

    let reach: Reach;

    try {
      const response = await fetcher(url, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });

      await response.body?.cancel().catch(() => undefined);
      reach = { state: response.ok ? "answers" : "no_answer", status: response.status };
    } catch {
      reach = { state: "no_answer", status: null };
    }

    known.set(url, { at: now(), reach });

    return reach;
  };
}
