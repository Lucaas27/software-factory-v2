import { Plus, Trash2 } from "lucide-react";
import { useId } from "react";
import { maxJobEnvironmentVariables } from "../../secrets/env";
import { Button } from "../ui/button";
import { Input } from "../ui/field";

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
    <fieldset className="m-0 flex flex-col gap-2 border-0 p-0" disabled={disabled}>
      <legend className="mb-1 p-0 text-sm font-medium">Environment variables (optional)</legend>
      <p className="m-0 text-xs text-muted-foreground">
        Only for this job's agent. They are stored encrypted, hidden in the dashboard and masked in the job history.
        They can be replaced but never shown again.
      </p>
      {rows.map((row, index) => (
        <div key={index} className="flex items-center gap-2">
          <label htmlFor={`${id}-name-${index}`} className="sr-only">
            Name
          </label>
          <Input
            id={`${id}-name-${index}`}
            value={row.name}
            placeholder="DATABASE_URL"
            autoComplete="off"
            maxLength={64}
            className="font-mono text-xs"
            onChange={(event) =>
              onChange(
                rows.map((item, at) => (at === index ? { ...item, name: event.target.value.toUpperCase() } : item)),
              )
            }
          />
          <label htmlFor={`${id}-value-${index}`} className="sr-only">
            Value
          </label>
          <Input
            id={`${id}-value-${index}`}
            type="password"
            value={row.value}
            placeholder="Value"
            autoComplete="off"
            maxLength={4096}
            onChange={(event) =>
              onChange(rows.map((item, at) => (at === index ? { ...item, value: event.target.value } : item)))
            }
          />
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Remove"
            onClick={() => onChange(rows.filter((_, at) => at !== index))}
          >
            <Trash2 />
          </Button>
        </div>
      ))}
      {rows.length < maxJobEnvironmentVariables && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="self-start"
          onClick={() => onChange([...rows, { name: "", value: "" }])}
        >
          <Plus />
          Add a variable
        </Button>
      )}
    </fieldset>
  );
}
