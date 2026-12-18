import type { Mailer } from "./mailer.ts";

// A header that is not a whole number becomes null.
function quota(value: string | null): number | null {
  if (value === null || !/^\d+$/.test(value.trim())) return null;
  const n = Number(value.trim());
  return Number.isSafeInteger(n) ? n : null;
}

// Resend's shared test sender works on the free plan before a domain is verified.
const DEFAULT_FROM = "onboarding@resend.dev";

export function createResendMailer(
  apiKey: string,
  fetcher: typeof fetch = (...args) => fetch(...args),
  from = DEFAULT_FROM,
): Mailer {
  return {
    async send(message) {
      const res = await fetcher("https://api.resend.com/emails", {
        method: "POST",
        headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({ from, to: [message.to], subject: message.subject, text: message.text }),
      });
      // Status only: the response body could echo the key back.
      if (!res.ok) throw new Error(`resend_failed_${res.status}`);
      // The factory reads this line from Workers Logs to warn before the free mail limit.
      const daily = res.headers.get("x-resend-daily-quota");
      const monthly = res.headers.get("x-resend-monthly-quota");
      if (daily !== null || monthly !== null) {
        console.log(JSON.stringify({ kind: "resend-quota", daily: quota(daily), monthly: quota(monthly) }));
      }
    },
  };
}
