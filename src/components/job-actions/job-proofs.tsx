"use client";

import { useEffect, useState } from "react";
import { getJobProofs, type JobProof, proofUrl } from "./api";

/** Screenshots and command output the agent saved to show a change works. Loaded when opened. */
export function JobProofs({ jobId }: { jobId: string }) {
  const [open, setOpen] = useState(false);
  const [proofs, setProofs] = useState<JobProof[] | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!open) {
      return;
    }

    let cancelled = false;

    getJobProofs(jobId).then(
      (next) => {
        if (!cancelled) {
          setProofs(next);
          setFailed(false);
        }
      },
      () => {
        if (!cancelled) {
          setFailed(true);
        }
      },
    );

    return () => {
      cancelled = true;
    };
  }, [open, jobId]);

  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>Proof it works</summary>
      {failed ? <p role="alert">Could not load the proof files.</p> : null}
      {proofs === null && !failed ? <p role="status">Loading…</p> : null}
      {proofs?.length === 0 ? <p>The agent has not saved any proof yet. Files are kept for 30 days.</p> : null}
      {proofs?.length ? (
        <ul className="job-proofs">
          {proofs.map((proof) => (
            <li key={proof.id}>
              <a href={proofUrl(jobId, proof.id)} target="_blank" rel="noreferrer">
                {proof.name}
              </a>
              {proof.kind === "image" ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={proofUrl(jobId, proof.id)} alt={proof.name} loading="lazy" />
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </details>
  );
}
