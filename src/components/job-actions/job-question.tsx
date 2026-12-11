"use client";

import { useEffect, useState } from "react";
import { Markdown } from "../ui/markdown";
import { answerJobQuestion, getJobQuestion, type JobQuestion } from "./api";

const refreshMs = 5_000;

/** Shows the agent's question while the job waits, and lets the person answer it. */
export function JobQuestionPanel({ jobId, waiting }: { jobId: string; waiting: boolean }) {
  const [question, setQuestion] = useState<JobQuestion | null>(null);
  const [text, setText] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!waiting) {
      return;
    }

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    async function load() {
      try {
        const next = await getJobQuestion(jobId);

        if (!cancelled) {
          setQuestion(next);
        }
      } catch {
        // The next refresh tries again.
      }

      if (!cancelled) {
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
  }, [waiting, jobId]);

  if (!waiting || !question) {
    return null;
  }

  async function send() {
    setBusy(true);
    setMessage(null);

    try {
      setQuestion(await answerJobQuestion(jobId, text));
      setText("");
      setMessage("Sent. The agent will carry on shortly.");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not send the answer.");
    } finally {
      setBusy(false);
    }
  }

  const answered = question.answer !== null;

  return (
    <section aria-label="The agent has a question">
      <h3>The agent has a question</h3>
      <Markdown>{question.question}</Markdown>
      {answered ? (
        <p role="status">You answered: {question.answer}</p>
      ) : (
        <>
          <label>
            Your answer
            <textarea
              value={text}
              maxLength={4000}
              rows={3}
              disabled={busy}
              onChange={(event) => setText(event.target.value)}
            />
          </label>
          <p>Do not type passwords or keys here. Use the job's environment variables for those.</p>
          <button type="button" disabled={busy || !text.trim()} onClick={() => void send()}>
            Send answer
          </button>
        </>
      )}
      {message ? <p role="status">{message}</p> : null}
    </section>
  );
}
