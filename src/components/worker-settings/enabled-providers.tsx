"use client";

import { useEffect, useState } from "react";
import { getSettings, type Provider, providers } from "./api";
import { providerLabels } from "./provider-fields";

/** The agents that are switched on, plus one a job already has. Before they are known, all of them. */
export function enabledOf(enabled: readonly Provider[] | null, all: readonly Provider[], keep?: string): Provider[] {
  return all.filter((provider) => enabled === null || enabled.includes(provider) || provider === keep);
}

/** The agents switched on in Settings, or null until that is known. */
export function useEnabledProviders(): Provider[] | null {
  const [enabled, setEnabled] = useState<Provider[] | null>(null);

  useEffect(() => {
    let current = true;
    getSettings().then(
      (settings) => {
        if (current) {
          setEnabled(settings.enabledProviders);
        }
      },
      () => {},
    );

    return () => {
      current = false;
    };
  }, []);

  return enabled;
}

/** A chosen agent that is moved to the first one switched on if it is not. */
export function useProviderChoice(initial: string, keep?: string): [string, (value: string) => void, Provider[]] {
  const enabled = useEnabledProviders();
  const [provider, setProvider] = useState(initial);
  const options = enabledOf(enabled, providers, keep);

  useEffect(() => {
    if (enabled && !options.includes(provider as Provider) && options[0]) {
      setProvider(options[0]);
    }
  }, [enabled, options, provider]);

  return [provider, setProvider, options];
}

export function ProviderOptions({ options }: { options: readonly Provider[] }) {
  return options.map((provider) => (
    <option key={provider} value={provider}>
      {providerLabels[provider]}
    </option>
  ));
}
