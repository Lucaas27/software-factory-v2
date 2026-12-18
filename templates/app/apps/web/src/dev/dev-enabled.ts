// Fails closed: only staging and development turn it on, so production, an unset mode and any
// mode we did not think of have no developer page.
export function devPageEnabled(mode: string | undefined): boolean {
  return mode === "development" || mode === "staging";
}
