import { useId } from "react";
import { maxJobEnvironmentVariables } from "../../secrets/env";

export type EnvironmentRow = { name: string; value: string };

/** Name and value rows. Values are hidden as they are typed and can never be shown again after saving. */
export function EnvironmentFields({
  rows,
  onChange,
  disabled,
}: {
  rows: EnvironmentRow[];
  onChange: (rows: EnvironmentRow[]) => void;
  disabled?: boolean;
}) {
  const id = useId();

  return (
    <fieldset className="environment-fields" disabled={disabled}>
      <legend>Environment variables (optional)</legend>
      <p>
        Only for this job's agent. They are stored encrypted, hidden in the dashboard and masked in the job
        history. They can be replaced but never shown again.
      </p>
      {rows.map((row, index) => (
        <div key={index} className="environment-row">
          <label htmlFor={`${id}-name-${index}`}>Name</label>
          <input
            id={`${id}-name-${index}`}
            value={row.name}
            placeholder="DATABASE_URL"
            autoComplete="off"
            maxLength={64}
            onChange={(event) => onChange(rows.map((item, at) => at === index
              ? { ...item, name: event.target.value.toUpperCase() }
              : item))}
          />
          <label htmlFor={`${id}-value-${index}`}>Value</label>
          <input
            id={`${id}-value-${index}`}
            type="password"
            value={row.value}
            autoComplete="off"
            maxLength={4096}
            onChange={(event) => onChange(rows.map((item, at) => at === index
              ? { ...item, value: event.target.value }
              : item))}
          />
          <button type="button" onClick={() => onChange(rows.filter((_, at) => at !== index))}>
            Remove
          </button>
        </div>
      ))}
      {rows.length < maxJobEnvironmentVariables && (
        <button type="button" onClick={() => onChange([...rows, { name: "", value: "" }])}>
          Add a variable
        </button>
      )}
    </fieldset>
  );
}
