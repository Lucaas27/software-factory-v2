import { describe, expect, it, vi } from "vitest";
import { createFakeMailer } from "./fake.ts";
import { createResendMailer } from "./resend.ts";

const message = { to: "a@example.com", subject: "Hi", text: "Hello" };

describe("fake mailer", () => {
  it("records what it is asked to send", async () => {
    const mailer = createFakeMailer();
    await mailer.send(message);
    expect(mailer.sent).toEqual([message]);
  });
});

describe("resend mailer", () => {
  it("posts to Resend with the bearer key", async () => {
    const fetcher = vi.fn(async () => new Response("{}", { status: 200 }));
    await createResendMailer("re_secret_key", fetcher as unknown as typeof fetch, "App <app@example.com>").send(
      message,
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.resend.com/emails");
    expect(init.method).toBe("POST");
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer re_secret_key");
    expect(JSON.parse(String(init.body))).toEqual({
      from: "App <app@example.com>",
      to: ["a@example.com"],
      subject: "Hi",
      text: "Hello",
    });
  });

  it("never logs the key and keeps it out of error messages", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => {}),
    );
    const ok = vi.fn(async () => new Response("{}", { status: 200 }));
    await createResendMailer("re_secret_key", ok as unknown as typeof fetch).send(message);

    const failing = vi.fn(async () => new Response("bad key re_secret_key", { status: 401 }));
    const error = await createResendMailer("re_secret_key", failing as unknown as typeof fetch)
      .send(message)
      .then(
        () => null,
        (e: Error) => e,
      );
    expect(error).toBeInstanceOf(Error);
    expect(String(error?.message)).not.toContain("re_secret_key");
    expect(String(error?.message)).toContain("401");
    for (const spy of spies) expect(JSON.stringify(spy.mock.calls)).not.toContain("re_secret_key");
    vi.restoreAllMocks();
  });

  it("logs Resend's quota headers as one resend-quota line", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const fetcher = vi.fn(
      async () =>
        new Response("{}", {
          status: 200,
          headers: { "x-resend-daily-quota": "12", "x-resend-monthly-quota": "340" },
        }),
    );
    await createResendMailer("re_secret_key", fetcher as unknown as typeof fetch).send(message);
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.parse(log.mock.calls[0]?.[0] as string)).toEqual({ kind: "resend-quota", daily: 12, monthly: 340 });
    vi.restoreAllMocks();
  });

  it("logs null for a header that is not an integer, and nothing when both are missing", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const odd = vi.fn(async () => new Response("{}", { status: 200, headers: { "x-resend-daily-quota": "lots" } }));
    await createResendMailer("k", odd as unknown as typeof fetch).send(message);
    expect(JSON.parse(log.mock.calls[0]?.[0] as string)).toEqual({ kind: "resend-quota", daily: null, monthly: null });
    log.mockClear();
    const none = vi.fn(async () => new Response("{}", { status: 200 }));
    await createResendMailer("k", none as unknown as typeof fetch).send(message);
    expect(log).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });
});
