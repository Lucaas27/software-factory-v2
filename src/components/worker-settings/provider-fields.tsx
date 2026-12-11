import { type Provider, providers } from "./api";

export const providerLabels: Record<Provider, string> = {
  claude: "Claude Code",
  codex: "Codex",
  copilot: "Copilot CLI",
};

export function ProviderFields({
  value,
  onChange,
  legend,
  disabled,
}: {
  value: Provider[];
  onChange: (value: Provider[]) => void;
  legend: string;
  disabled?: boolean;
}) {
  return (
    <fieldset disabled={disabled}>
      <legend>{legend}</legend>
      {providers.map((provider) => (
        <label key={provider} className="inline-flex min-h-11 items-center gap-2">
          <input
            type="checkbox"
            checked={value.includes(provider)}
            onChange={(event) =>
              onChange(event.target.checked ? [...value, provider] : value.filter((item) => item !== provider))
            }
          />
          {providerLabels[provider]}
        </label>
      ))}
    </fieldset>
  );
}
