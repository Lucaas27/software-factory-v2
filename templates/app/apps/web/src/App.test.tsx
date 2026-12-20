import { render, screen } from "@testing-library/react";
import { expect, test } from "vitest";
import { App } from "./App";

// phone-start
test("/ is the page that sends people to the app", () => {
  render(<App path="/" mode="production" />);
  expect(screen.getByText("Coming soon on the App Store")).toBeTruthy();
});

// phone-end

test("/home is the home feature", () => {
  render(<App path="/home" mode="production" />);
  expect(screen.getByText("First sample item")).toBeTruthy();
});

test("/dev shows the dev page outside production", async () => {
  render(<App path="/dev" mode="development" />);
  expect(await screen.findByText("Developer")).toBeTruthy();
});

test("/dev falls back to the home feature in production", () => {
  render(<App path="/dev" mode="production" />);
  expect(screen.getByText("First sample item")).toBeTruthy();
});
