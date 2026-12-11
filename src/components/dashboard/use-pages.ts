import { useCallback, useEffect, useRef, useState } from "react";
import { DashboardApiError, type Page } from "./api";

type PageState<T> = {
  items: T[];
  nextCursor: string | null;
  loaded: boolean;
  loading: boolean;
  error: string | null;
  accessDenied: boolean;
};

export async function reloadPages<T>(
  load: (cursor?: string) => Promise<Page<T>>,
  count: number,
): Promise<{ page: Page<T>; count: number; cursors: Set<string> }> {
  const items: T[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  let nextCursor: string | null = null;
  let loaded = 0;
  do {
    const page = await load(cursor);
    loaded += 1;
    items.push(...page.items);
    nextCursor = page.nextCursor;
    if (cursor) {
      cursors.add(cursor);
    }
    if (nextCursor && (nextCursor === cursor || cursors.has(nextCursor))) {
      throw new Error("The server returned a repeated page cursor.");
    }
    cursor = nextCursor ?? undefined;
  } while (cursor && loaded < count);
  return { page: { items, nextCursor }, count: loaded, cursors };
}

/**
 * Pages of a list. `key` names what is being listed: when it changes, the loaded pages are dropped and the
 * first page is fetched again with the newest `load`.
 */
export function usePages<T>(load: (cursor?: string) => Promise<Page<T>>, key = "") {
  const loadRef = useRef(load);
  loadRef.current = load;
  const [state, setState] = useState<PageState<T>>({
    items: [],
    nextCursor: null,
    loaded: false,
    loading: true,
    error: null,
    accessDenied: false,
  });
  const busy = useRef(false);
  const refreshPending = useRef(false);
  const seenCursors = useRef(new Set<string>());
  const pageCount = useRef(0);
  const generation = useRef(0);

  const invalidate = useCallback(() => {
    generation.current += 1;
    refreshPending.current = false;
    pageCount.current = 0;
    seenCursors.current.clear();
    setState({
      items: [],
      nextCursor: null,
      loaded: false,
      loading: false,
      error: "Your session cannot access this operation. Sign in again or check your access.",
      accessDenied: true,
    });
  }, []);

  const fetchPage = useCallback(
    async (cursor?: string) => {
      if (busy.current) {
        if (!cursor) {
          refreshPending.current = true;
        }
        return;
      }
      busy.current = true;
      const requestGeneration = generation.current;
      setState((previous) => ({ ...previous, loading: true, error: null }));
      try {
        let page: Page<T>;
        if (!cursor) {
          const result = await reloadPages((next) => loadRef.current(next), Math.max(pageCount.current, 1));
          if (requestGeneration !== generation.current) {
            return;
          }
          page = result.page;
          seenCursors.current = result.cursors;
          pageCount.current = result.count;
        } else {
          page = await loadRef.current(cursor);
          if (requestGeneration !== generation.current) {
            return;
          }
          seenCursors.current.add(cursor);
          if (page.nextCursor && seenCursors.current.has(page.nextCursor)) {
            throw new Error("The server returned a repeated page cursor.");
          }
          pageCount.current += 1;
        }
        setState((previous) => ({
          items: cursor ? [...previous.items, ...page.items] : page.items,
          nextCursor: page.nextCursor,
          loaded: true,
          loading: false,
          error: null,
          accessDenied: false,
        }));
      } catch (error) {
        if (requestGeneration !== generation.current) {
          return;
        }
        if (error instanceof DashboardApiError && (error.status === 401 || error.status === 403)) {
          invalidate();
          return;
        }
        setState((previous) => ({
          ...previous,
          loading: false,
          error: error instanceof Error ? error.message : "The request could not be completed.",
        }));
      } finally {
        busy.current = false;
        if (refreshPending.current) {
          refreshPending.current = false;
          void fetchPage();
        }
      }
    },
    [invalidate],
  );

  const firstKey = useRef(key);

  useEffect(() => {
    if (firstKey.current !== key) {
      // A different list: forget the old pages, and drop whatever an earlier request is still bringing.
      firstKey.current = key;
      generation.current += 1;
      pageCount.current = 0;
      seenCursors.current.clear();
      setState({ items: [], nextCursor: null, loaded: false, loading: true, error: null, accessDenied: false });
    }

    void fetchPage();
  }, [fetchPage, key]);

  return {
    ...state,
    invalidate,
    refresh: () => fetchPage(),
    loadMore: () => (state.nextCursor ? fetchPage(state.nextCursor) : Promise.resolve()),
  };
}
