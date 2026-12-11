import { useCallback } from "react";
import { listJobs } from "../dashboard/api";
import { usePages } from "../dashboard/use-pages";
import { useProject } from "../shell/project-context";

/** Jobs of the repository chosen in the sidebar (or all), newest first, a page at a time. */
export function useJobs(archived = false) {
  const { repoId } = useProject();
  const load = useCallback(
    (cursor?: string) => listJobs(cursor, repoId || undefined, archived),
    [repoId, archived],
  );

  return usePages(load, `${repoId}:${archived}`);
}
