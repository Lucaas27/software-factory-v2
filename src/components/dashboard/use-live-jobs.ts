import { useEffect, useRef, useState } from "react";
import { listJobs } from "./api";
import { selectLiveJobs, startLiveJobs, type LiveJob, type LiveStatus } from "./live-jobs";

export function useLiveJobs(
  jobs: readonly LiveJob[],
  enabled: boolean,
  refresh: () => void,
  onAccessDenied: () => void,
) {
  const [status, setStatus] = useState<{ state: LiveStatus; count: number }>({ state: "connecting", count: 0 });
  const refreshRef = useRef(refresh);
  const deniedRef = useRef(onAccessDenied);
  refreshRef.current = refresh;
  deniedRef.current = onAccessDenied;
  const selection = selectLiveJobs(jobs);
  const ids = JSON.stringify(selection.map((job) => job.id));
  const selectionRef = useRef(selection);
  selectionRef.current = selection;

  useEffect(() => {
    if (!enabled) {
      setStatus({ state: "access-denied", count: 0 });
      return;
    }
    return startLiveJobs({
      jobs: selectionRef.current,
      open: (url) => new EventSource(url),
      refresh: () => refreshRef.current(),
      checkAccess: () => listJobs(),
      onAccessDenied: () => deniedRef.current(),
      onStatus: (state, count) => setStatus({ state, count }),
    });
  }, [enabled, ids]);

  return status;
}
