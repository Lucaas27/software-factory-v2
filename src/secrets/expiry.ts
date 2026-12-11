// When the Claude token stops working. `claude setup-token` makes tokens that last a year, and the factory only knows
// when one was saved, so the date is approximate. Browser-safe.

const day = 24 * 60 * 60 * 1_000;
const lifetimeDays = 365;
const warningDays = 30;

export type ClaudeExpiry = { expiresAt: number; daysLeft: number; state: "ok" | "soon" | "expired" };

export function claudeExpiry(
  tokens: readonly { name: string; source: string | null; updatedAt: number | null }[],
  now: number,
): ClaudeExpiry | null {
  const token = tokens.find((item) => item.name === "claude_oauth");

  if (token?.source !== "settings" || token.updatedAt === null) {
    return null;
  }

  const expiresAt = token.updatedAt + lifetimeDays * day;
  const daysLeft = Math.max(0, Math.ceil((expiresAt - now) / day));

  return { expiresAt, daysLeft, state: daysLeft === 0 ? "expired" : daysLeft <= warningDays ? "soon" : "ok" };
}
