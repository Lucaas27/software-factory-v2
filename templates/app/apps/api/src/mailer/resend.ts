import type { Mailer } from "./mailer.ts";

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
    },
  };
}
