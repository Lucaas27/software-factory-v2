"use client";

import { useEffect, useState } from "react";
import type { Protection } from "../../secrets/protect";
import { answerProtection, holderOf, ProtectionFields, useProtectionAllowed } from "../dashboard/protection-fields";
import { Markdown } from "../ui/markdown";
import { answerJobQuestion, getJobQuestion, type JobQuestion } from "./api";

const refreshMs = 5_000;

/** Shows the agent's question while the job waits, and lets the person answer it. */
export function JobQuestionPanel({ jobId, waiting }: { jobId: string; waiting: boolean }) {
  const [question, setQuestion] = useState<JobQuestion | null>(null);
  const [text, setText] = useState("");
  const [values, setValues] = useState<Record<string, string>>({});
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [choices, setChoices] = useState<Record<string, Protection | null>>({});
  const allowed = useProtectionAllowed();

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

  const wanted = question.secrets;
  const given = wanted
    .filter((name) => values[name])
    .map((name) => {
      const kept = answerProtection(name, choices[name], question.saved ?? {}, allowed === true);

      return {
        name,
        value: values[name]!,
        ...(kept === undefined ? {} : { hosts: kept === null ? null : kept.hosts, inBody: kept?.inBody ?? false }),
      };
    });

  async function send() {
    setBusy(true);
    setMessage(null);

    try {
      setQuestion(await answerJobQuestion(jobId, text, wanted.length ? given : undefined));
      setText("");
      setValues({});
      setMessage("Sent. The agent will carry on shortly.");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not send the answer.");
    } finally {
      setBusy(false);
    }
  }

  const answered = question.answer !== null;

  return (
    <section aria-label="The agent has a question" className="flex flex-col gap-3 [&_p]:m-0">
      <h3>The agent has a question</h3>
      <Markdown>{question.question}</Markdown>
      {answered ? (
        <p role="status">
          {question.byLead ? "The lead agent" : "You"} answered: {question.answer}
        </p>
      ) : (
        <>
          {wanted.map((name) => (
            <div key={name} className="flex flex-col gap-1">
              <label className="flex flex-col gap-1 font-mono text-xs">
                {name}
                <input
                  type="password"
                  autoComplete="off"
                  maxLength={4096}
                  value={values[name] ?? ""}
                  disabled={busy}
                  onChange={(event) => setValues({ ...values, [name]: event.target.value })}
                />
              </label>
              {allowed && (
                <ProtectionFields
                  name={name}
                  value={holderOf(
                    name,
                    choices[name] === undefined ? undefined : { name, value: choices[name] },
                    question.saved ?? {},
                  )}
                  onChange={(protection) => setChoices({ ...choices, [name]: protection })}
                />
              )}
            </div>
          ))}
          {wanted.length ? (
            <p>
              Saved as secrets of this repository, so later jobs have them too. Leave one empty to carry on without it.
              The agent can read what is given to it, so prefer test keys.
            </p>
          ) : null}
          <label className="flex flex-col gap-1">
            {wanted.length ? "Note to the agent (optional)" : "Your answer"}
            <textarea
              value={text}
              maxLength={3000}
              rows={3}
              disabled={busy}
              onChange={(event) => setText(event.target.value)}
            />
          </label>
          <p>
            {wanted.length
              ? "Do not put keys in the note; it is not hidden."
              : "Do not type passwords or keys here. Use the job's environment variables for those."}
          </p>
          <button type="button" disabled={busy || (!wanted.length && !text.trim())} onClick={() => void send()}>
            {!wanted.length ? "Send answer" : given.length ? "Save and continue" : "Continue without them"}
          </button>
        </>
      )}
      {message ? <p role="status">{message}</p> : null}
    </section>
  );
}
