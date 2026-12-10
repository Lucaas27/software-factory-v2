import { z } from "zod";

/**
 * What happens to a job's work once it passes verification.
 * - manual: nothing leaves the worker. A person reviews and pushes (the default).
 * - open_pr: the worker pushes the job branch and opens a pull request.
 * - auto_merge: as open_pr, then merges when every guard passes. Not supported by every provider.
 */
export const deliveryModes = ["manual", "open_pr", "auto_merge"] as const;
export const deliveryMode = z.enum(deliveryModes);
export type DeliveryMode = z.infer<typeof deliveryMode>;

/** Modes the control plane accepts today. */
export const selectableDeliveryModes = ["manual", "open_pr", "auto_merge"] as const;
export const selectableDeliveryMode = z.enum(selectableDeliveryModes);

export const defaultDeliveryMode: DeliveryMode = "manual";

export const deliveryModeLabels: Record<DeliveryMode, string> = {
  manual: "Off: I review and push myself",
  open_pr: "Open a pull request only",
  auto_merge: "Open a pull request and merge it when checks pass",
};

/** Repository override wins over the global default. Unsupported combinations never widen what happens. */
export function effectiveDeliveryMode(
  globalMode: DeliveryMode,
  repositoryMode: DeliveryMode | null,
  provider: "github" | "bitbucket",
): DeliveryMode {
  const mode = repositoryMode ?? globalMode;

  // Bitbucket Cloud cannot guard a merge against a changed head commit, so the factory never merges there.
  if (mode === "auto_merge" && provider === "bitbucket") {
    return "open_pr";
  }

  return mode;
}
