"use client";

import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { enrollWorker, listWorkers, type Provider, revokeWorker, type Worker } from "./api";
import { ExecutionSettings } from "./execution-settings";
import { ProviderFields } from "./provider-fields";
import { EnrollmentToken, WorkerRow } from "./worker-display";
import "./worker-settings.css";

/** `showWorkers` is false where the server runs jobs itself, so there is nothing to enroll or revoke. */
export function WorkerSettings({ showWorkers = true }: { showWorkers?: boolean }) {
  const headingId = useId();
  const [workers, setWorkers] = useState<Worker[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [selected, setSelected] = useState<Provider[]>([]);
  const [token, setToken] = useState<{ value: string; expiresAt: number } | null>(null);
  const [enrolling, setEnrolling] = useState(false);
  const [enrollmentMessage, setEnrollmentMessage] = useState<string | null>(null);
  const [confirmation, setConfirmation] = useState<Worker | null>(null);
  const [revoking, setRevoking] = useState(false);
  const [revokeMessage, setRevokeMessage] = useState<string | null>(null);
  const listBusy = useRef(false);
  const refreshPending = useRef(false);
  const enrollBusy = useRef(false);
  const revokeBusy = useRef(false);
  const confirmButton = useRef<HTMLButtonElement>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const workersHeading = useRef<HTMLHeadingElement>(null);
  const seenCursors = useRef(new Set<string>());

  async function load(next?: string) {
    if (listBusy.current) {
      if (!next) {
        refreshPending.current = true;
      }

      return;
    }

    listBusy.current = true;
    setLoading(true);
    setListError(null);

    try {
      const page = await listWorkers(next);

      if (page.nextCursor && (page.nextCursor === next || seenCursors.current.has(page.nextCursor)) && next) {
        throw new Error("The server returned a repeated page cursor.");
      }
      if (!next) {
        seenCursors.current.clear();
      }

      if (page.nextCursor) {
        seenCursors.current.add(page.nextCursor);
      }

      setWorkers((previous) =>
        next
          ? [...previous.filter((item) => !page.workers.some((worker) => worker.id === item.id)), ...page.workers]
          : page.workers,
      );
      setCursor(page.nextCursor);
      setLoaded(true);
    } catch (error) {
      setListError(error instanceof Error ? error.message : "Could not load workers.");
    } finally {
      listBusy.current = false;
      setLoading(false);

      if (refreshPending.current) {
        refreshPending.current = false;
        void load();
      }
    }
  }

  useEffect(() => {
    if (showWorkers) {
      void load();
    }
  }, [showWorkers]);

  useEffect(() => {
    if (confirmation) {
      confirmButton.current?.focus();
    }
  }, [confirmation]);

  async function enroll(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    if (enrollBusy.current || token) {
      return;
    }

    if (!name.trim() || selected.length === 0) {
      setEnrollmentMessage("Enter a name and select at least one provider.");
      return;
    }

    enrollBusy.current = true;
    setEnrolling(true);
    setEnrollmentMessage(null);

    try {
      const result = await enrollWorker(name.trim(), selected);

      setToken({ value: result.token, expiresAt: result.expiresAt });
      setName("");
      setSelected([]);
      setEnrollmentMessage("Enrollment created.");
      void load();
    } catch (error) {
      setEnrollmentMessage(
        `${error instanceof Error ? error.message : "Enrollment failed."} ` +
          "The outcome may be unknown. Refresh the worker list before creating another enrollment; " +
          "a lost token cannot be recovered.",
      );
    } finally {
      enrollBusy.current = false;
      setEnrolling(false);
    }
  }

  function cancelRevoke() {
    setConfirmation(null);
    trigger.current?.focus();
  }

  async function revoke() {
    if (!confirmation || revokeBusy.current) {
      return;
    }

    revokeBusy.current = true;
    setRevoking(true);
    setRevokeMessage(null);

    try {
      await revokeWorker(confirmation.id);

      setWorkers((current) =>
        current.map((item) => (item.id === confirmation.id ? { ...item, status: "revoked" } : item)),
      );
      setConfirmation(null);
      setRevokeMessage("Worker revoked.");
      workersHeading.current?.focus();
      void load();
    } catch (error) {
      setRevokeMessage(
        `${error instanceof Error ? error.message : "Revocation failed."} ` +
          "The outcome may be unknown. Refresh the worker list to check.",
      );
      setConfirmation(null);
      trigger.current?.focus();
    } finally {
      revokeBusy.current = false;
      setRevoking(false);
    }
  }

  return (
    <>
      <ExecutionSettings />
      {showWorkers && (
        <div className="legacy-section">
          <div className="worker-settings">
            <section id="workers" aria-labelledby={headingId}>
              <h2 id={headingId}>Workers</h2>
              <form onSubmit={enroll}>
                <h3>Enroll a worker</h3>
                <label>
                  Worker name
                  <input
                    required
                    maxLength={100}
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                    disabled={enrolling || token !== null}
                  />
                </label>
                <ProviderFields
                  legend="Worker providers (select at least one)"
                  value={selected}
                  onChange={setSelected}
                  disabled={enrolling || token !== null}
                />
                <button type="submit" disabled={enrolling || token !== null}>
                  {enrolling ? "Creating enrollment…" : "Create enrollment"}
                </button>
              </form>
              {enrollmentMessage && <p role={token ? "status" : "alert"}>{enrollmentMessage}</p>}
              {token && (
                <EnrollmentToken
                  value={token.value}
                  expiresAt={token.expiresAt}
                  onDismiss={() => {
                    setToken(null);
                    setEnrollmentMessage(null);
                  }}
                />
              )}
              <div className="worker-settings-list">
                <h3 ref={workersHeading} tabIndex={-1}>
                  Registered workers
                </h3>
                <button type="button" onClick={() => void load()} disabled={loading}>
                  Refresh workers
                </button>
                {loading && <p role="status">Loading workers…</p>}
                {listError && <p role="alert">Could not load workers. {listError}</p>}
                {loaded && workers.length === 0 && !loading && !listError && <p>No workers found.</p>}
                {workers.length > 0 && (
                  <ul>
                    {workers.map((worker) => (
                      <WorkerRow
                        key={worker.id}
                        worker={worker}
                        confirming={confirmation?.id === worker.id}
                        revoking={revoking}
                        confirmButton={confirmButton}
                        onSelect={(button) => {
                          trigger.current = button;
                          setRevokeMessage(null);
                          setConfirmation(worker);
                        }}
                        onConfirm={() => void revoke()}
                        onCancel={cancelRevoke}
                      />
                    ))}
                  </ul>
                )}
                {cursor && (
                  <button type="button" disabled={loading} onClick={() => void load(cursor)}>
                    Load more workers
                  </button>
                )}
                {revokeMessage && (
                  <p role={revokeMessage === "Worker revoked." ? "status" : "alert"}>{revokeMessage}</p>
                )}
              </div>
            </section>
          </div>
        </div>
      )}
    </>
  );
}

export default WorkerSettings;
