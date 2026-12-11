"use client";

import { Markdown } from "../ui/markdown";
import { useEffect, useState } from "react";
import { getJobNotes, type JobNote } from "./api";

const refreshMs = 4_000;

/** A plain-language history of what the factory and the agent did, oldest first. Refreshes while the job runs. */
export function JobProgress({ jobId, live }: { jobId: string; live: boolean }) {
  const [open, setOpen] = useState(false);
  const [notes, setNotes] = useState<JobNote[] | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!open) {
      return;
    }

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    async function load() {
      try {
        const next = await getJobNotes(jobId);

        if (!cancelled) {
          setNotes(next);
          setFailed(false);
        }
      } catch {
        if (!cancelled) {
          setFailed(true);
        }
      }

      if (!cancelled && live) {
        timer = setTimeout(() => void load(), refreshMs);
      }
    }

    void load();

    return () => {
      cancelled = true;
      if (timer) {
        clearTimeout(timer);
      }
    };
  }, [open, live, jobId]);

  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>What happened</summary>
      {failed ? <p role="alert">Could not load the history.</p> : null}
      {notes === null && !failed ? <p role="status">Loading…</p> : null}
      {notes?.length === 0 ? <p>Nothing has been reported yet.</p> : null}
      {notes?.length ? (
        <ol>
          {notes.map((note) => (
            <li key={note.id}>
              <time dateTime={new Date(note.createdAt).toISOString()}>
                {new Date(note.createdAt).toLocaleTimeString()}
              </time>
              {" "}
              <strong>{note.source === "agent" ? "Agent" : "Factory"}</strong>
              {note.generation > 1 ? ` (attempt ${note.generation})` : ""}
              {": "}
              <Markdown className="inline-block align-top">{note.text}</Markdown>
            </li>
          ))}
        </ol>
      ) : null}
    </details>
  );
}
