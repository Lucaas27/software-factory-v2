import type { ProjectRepository } from "../../goals/new-project";
import { Field, Input } from "../ui/field";

/** The first step of a new project's plan: the repository the factory creates on approval. */
export function ProjectRepositoryCard({
  repository,
  onChange,
  readOnly = false,
}: {
  repository: ProjectRepository;
  onChange: (repository: ProjectRepository) => void;
  readOnly?: boolean;
}) {
  return (
    <div className="flex flex-col gap-3 rounded-lg border border-primary/50 bg-card p-4">
      <h3 className="m-0 text-base font-medium">New repository</h3>
      <Field label="Name">
        <Input
          value={repository.name}
          maxLength={100}
          readOnly={readOnly}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          onChange={(event) => onChange({ ...repository, name: event.target.value })}
        />
      </Field>
      <Field label="Description">
        <Input
          value={repository.description}
          maxLength={350}
          readOnly={readOnly}
          onChange={(event) => onChange({ ...repository, description: event.target.value })}
        />
      </Field>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={repository.private}
          disabled={readOnly}
          onChange={(event) => onChange({ ...repository, private: event.target.checked })}
        />
        Private
      </label>
      <p className="m-0 text-xs text-muted-foreground">Approving creates this repository on GitHub, then the jobs.</p>
    </div>
  );
}
