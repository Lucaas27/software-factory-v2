import { render, screen } from "@testing-library/react";
import { expect, test } from "vitest";
import { LandingScreen } from "./landing.screen";

test("names the app and says it is coming soon until there is a store link", () => {
  render(<LandingScreen name="Sample App" links={{ appStore: null }} />);
  expect(screen.getByRole("heading", { name: "Sample App" })).toBeTruthy();
  expect(screen.getByText("Coming soon on the App Store")).toBeTruthy();
  expect(screen.queryByRole("link")).toBeNull();
});

test("shows a download link to the store page when there is one", () => {
  render(<LandingScreen name="Sample App" links={{ appStore: "https://apps.apple.com/app/id123456789" }} />);
  const link = screen.getByRole("link", { name: "Download on the App Store" });
  expect(link.getAttribute("href")).toBe("https://apps.apple.com/app/id123456789");
});
