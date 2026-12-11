import type { RefObject } from "react";
import type { Worker } from "./api";

export function formatDate(value: number) {
  const result = new Date(value);

  return Number.isNaN(result.getTime()) ? "Unknown" : result.toLocaleString();
}

export function EnrollmentToken({
  value,
  expiresAt,
  onDismiss,
}: {
  value: string;
  expiresAt: number;
  onDismiss: () => void;
}) {
  return (
    <div className="worker-settings-token" aria-label="Enrollment token">
      <h3>Enrollment token — shown only once</h3>
      <p>Transfer this token securely to the worker. It expires {formatDate(expiresAt)}.</p>
      <p>If it is lost, it cannot be recovered. Revoke the worker and create a new enrollment.</p>
      <code>{value}</code>
      <button type="button" onClick={onDismiss}>
        Dismiss token
      </button>
    </div>
  );
}

export function WorkerRow({
  worker,
  confirming,
  revoking,
  confirmButton,
  onSelect,
  onConfirm,
  onCancel,
}: {
  worker: Worker;
  confirming: boolean;
  revoking: boolean;
  confirmButton: RefObject<HTMLButtonElement | null>;
  onSelect: (button: HTMLButtonElement) => void;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <li>
      <strong>{worker.name}</strong> — {worker.status}
      <p>Providers: {worker.providers.join(", ") || "none"}</p>
      <p>Enrollment expires: {formatDate(worker.enrollmentExpiresAt)}</p>
      {worker.status !== "revoked" && (
        <button
          type="button"
          disabled={revoking}
          aria-expanded={confirming}
          onClick={(event) => onSelect(event.currentTarget)}
        >
          Revoke {worker.name}
        </button>
      )}
      {confirming && worker.status !== "revoked" && (
        <div>
          <p>Revoke {worker.name}? This prevents future use of its credential.</p>
          <button ref={confirmButton} type="button" disabled={revoking} onClick={onConfirm}>
            {revoking ? "Revoking…" : `Confirm revoke ${worker.name}`}
          </button>
          <button type="button" disabled={revoking} onClick={onCancel}>
            Cancel
          </button>
        </div>
      )}
    </li>
  );
}
