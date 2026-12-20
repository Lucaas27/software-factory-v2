import { render, screen } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import { LandingScreen } from "./landing.screen";

const answer = (body: unknown) => vi.fn(async (_input: RequestInfo | URL) => new Response(JSON.stringify(body)));
const url = "https://apps.apple.com/us/app/sample/id123456789";

test("names the app and says it is coming soon while Apple does not know it", async () => {
  const fetcher = answer({ resultCount: 0, results: [] });
  render(
    <LandingScreen name="Sample App" bundleId="com.example.sample" links={{ appStore: null }} fetcher={fetcher} />,
  );
  expect(screen.getByRole("heading", { name: "Sample App" })).toBeTruthy();
  expect(screen.getByText("Coming soon on the App Store")).toBeTruthy();
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalled());
  expect(screen.queryByRole("link")).toBeNull();
});

test("asks Apple for the app by its bundle ID and links to the store page once it is live", async () => {
  const fetcher = answer({ resultCount: 1, results: [{ trackViewUrl: url }] });
  render(
    <LandingScreen name="Sample App" bundleId="com.example.sample" links={{ appStore: null }} fetcher={fetcher} />,
  );
  const link = await screen.findByRole("link", { name: "Download on the App Store" });
  expect(link.getAttribute("href")).toBe(url);
  expect(String(fetcher.mock.calls[0]?.[0])).toBe(
    "https://itunes.apple.com/lookup?bundleId=com.example.sample&country=gb",
  );
});

test("asks about another storefront when it is told to", async () => {
  const fetcher = answer({ resultCount: 0, results: [] });
  render(
    <LandingScreen
      name="Sample App"
      bundleId="com.example.sample"
      links={{ appStore: null }}
      country="us"
      fetcher={fetcher}
    />,
  );
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalled());
  expect(String(fetcher.mock.calls[0]?.[0])).toContain("&country=us");
});

test("stays on coming soon when Apple cannot be reached", async () => {
  const fetcher = vi.fn(async (_input: RequestInfo | URL): Promise<Response> => {
    throw new Error("offline");
  });
  render(
    <LandingScreen name="Sample App" bundleId="com.example.sample" links={{ appStore: null }} fetcher={fetcher} />,
  );
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalled());
  expect(screen.getByText("Coming soon on the App Store")).toBeTruthy();
});

test("uses a link set by hand and asks Apple nothing", () => {
  const fetcher = answer({ resultCount: 0, results: [] });
  render(<LandingScreen name="Sample App" bundleId="com.example.sample" links={{ appStore: url }} fetcher={fetcher} />);
  expect(screen.getByRole("link", { name: "Download on the App Store" }).getAttribute("href")).toBe(url);
  expect(fetcher).not.toHaveBeenCalled();
});
