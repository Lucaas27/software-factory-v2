import { render, screen } from "@testing-library/react";
import { expect, test } from "vitest";
import { App } from "./App";

test("/ is the home feature", () => {
  render(<App path="/" mode="production" />);
  expect(screen.getByText("First sample item")).toBeTruthy();
});

test("/dev shows the dev page outside production", async () => {
  render(<App path="/dev" mode="development" />);
  expect(await screen.findByText("Developer")).toBeTruthy();
});

test("/dev falls back to home in production", () => {
  render(<App path="/dev" mode="production" />);
  expect(screen.getByText("First sample item")).toBeTruthy();
});
